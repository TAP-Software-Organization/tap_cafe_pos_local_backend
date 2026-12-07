import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { $Enums, Prisma } from '@prisma/client';

import { PrismaService } from '../../common/prisma/prisma.service';
import {
  CreateProductDto,
  CreateStockCategoryDto,
  CreateProductUnitDto,
  CreateStoragePlaceDto,
  CreateSupplierDto,
  RecipeLineDto,
  SetRecipeDto,
  UpdateProductDto,
} from './dto/stock-catalog.dto';
import { resolveNet, wasteOf, yieldOf, type IncomingLine } from './recipe-net';
import { StockAvailabilityService } from './stock-availability.service';

const ZERO = new Prisma.Decimal(0);

/**
 * The warehouse catalogue, written from the till (card #134).
 *
 * The same rows the cafe admin writes in the cloud — products, their purchase
 * units, suppliers, storage places and recipes — all of them synced tables
 * carrying this branch's id, so whichever side types them, both ends up with
 * the same catalogue.
 *
 * Why the box needs its own copy of this at all: the admin of a branch works
 * on the tablet in the kitchen, not in a browser, and the line to the cloud
 * is the one thing a cafe cannot count on. A cook who cannot name a new
 * ingredient cannot take the delivery that arrived with it.
 *
 * Nothing here writes a movement — that is the ledger's job. This side keeps
 * the names and the recipes, which is also why none of it is append-only.
 */
@Injectable()
export class StockCatalogService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly availability: StockAvailabilityService,
  ) {}

  // ----- products -----

  async listProducts(branchId: string, includeInactive = false) {
    const products = await this.prisma.stockProduct.findMany({
      where: { branchId, ...(includeInactive ? {} : { isActive: true }) },
      orderBy: [{ nameEn: 'asc' }],
      include: { units: { orderBy: { code: 'asc' } } },
    });
    const recipes = await this.prisma.stockRecipeLine.findMany({
      where: { branchId, ownerKind: 'PRODUCT' },
      select: { ownerId: true },
    });
    const withRecipe = new Set(recipes.map((r) => r.ownerId));
    const costs = await this.averageCosts(branchId);
    const onHand = await this.balances(branchId);

    return products.map((p) => ({
      ...p,
      // A product with a recipe is a semi-finished good; the difference is
      // the recipe, not a flag somebody has to remember to set.
      isSemiFinished: withRecipe.has(p.id),
      avgCost: costs.get(p.id) ?? ZERO,
      onHand: onHand.get(p.id) ?? ZERO,
    }));
  }

  async createProduct(branchId: string, tenantId: string, dto: CreateProductDto) {
    return this.prisma.stockProduct.create({
      data: {
        branchId,
        tenantId,
        nameEn: dto.nameEn.trim(),
        nameRu: dto.nameRu?.trim() || null,
        nameTm: dto.nameTm?.trim() || null,
        baseUnit: dto.baseUnit,
        categoryId: await this.ownedCategory(branchId, dto.categoryId),
        storagePlaceId: await this.ownedPlace(branchId, dto.storagePlaceId),
        minQty: dto.minQty ?? null,
        plannedYield: dto.plannedYield ?? null,
        wastePercent: dto.wastePercent ?? null,
      },
      include: { units: true },
    });
  }

  async updateProduct(branchId: string, id: string, dto: UpdateProductDto) {
    await this.ownedProduct(branchId, id);
    const product = await this.prisma.stockProduct.update({
      where: { id },
      data: {
        nameEn: dto.nameEn.trim(),
        nameRu: dto.nameRu?.trim() || null,
        nameTm: dto.nameTm?.trim() || null,
        baseUnit: dto.baseUnit,
        minQty: dto.minQty ?? null,
        plannedYield: dto.plannedYield ?? null,
        // An older screen does not send it — leave the typical waste alone.
        ...(dto.wastePercent === undefined ? {} : { wastePercent: dto.wastePercent }),
        // То же и с группой: не передал — значит «оставь как было».
        ...(dto.categoryId === undefined
          ? {}
          : { categoryId: await this.ownedCategory(branchId, dto.categoryId) }),
        // И с домом: не передал — «оставь как было».
        ...(dto.storagePlaceId === undefined
          ? {}
          : { storagePlaceId: await this.ownedPlace(branchId, dto.storagePlaceId) }),
        ...(dto.isActive === undefined ? {} : { isActive: dto.isActive }),
      },
      include: { units: true },
    });
    // Retiring an ingredient takes every dish made of it off the menu, and
    // the till reads that from a cache measured in seconds.
    this.availability.invalidate(branchId);
    return product;
  }

  /**
   * Products are retired, never deleted.
   *
   * Every movement ever written points at one, and the ledger is the record
   * of what a cafe actually held; a deleted product would take its own
   * history with it.
   */
  async retireProduct(branchId: string, id: string) {
    await this.ownedProduct(branchId, id);
    const product = await this.prisma.stockProduct.update({
      where: { id },
      data: { isActive: false },
    });
    this.availability.invalidate(branchId);
    return product;
  }

  async addUnit(branchId: string, productId: string, dto: CreateProductUnitDto) {
    await this.ownedProduct(branchId, productId);
    if (dto.isPurchaseDefault) {
      await this.prisma.stockProductUnit.updateMany({
        where: { productId },
        data: { isPurchaseDefault: false },
      });
    }
    return this.prisma.stockProductUnit.create({
      data: {
        branchId,
        productId,
        code: dto.code.trim(),
        factorToBase: dto.factorToBase,
        isPurchaseDefault: dto.isPurchaseDefault ?? false,
      },
    });
  }

  async removeUnit(branchId: string, unitId: string) {
    const unit = await this.prisma.stockProductUnit.findFirst({ where: { id: unitId, branchId } });
    if (!unit) throw new NotFoundException('Unit not found');
    await this.prisma.stockProductUnit.delete({ where: { id: unitId } });
    return { ok: true };
  }

  // ----- suppliers and places -----

  listSuppliers(branchId: string) {
    return this.prisma.supplier.findMany({ where: { branchId }, orderBy: { name: 'asc' } });
  }

  createSupplier(branchId: string, dto: CreateSupplierDto) {
    return this.prisma.supplier.create({
      data: {
        branchId,
        name: dto.name.trim(),
        phone: dto.phone?.trim() || null,
        note: dto.note?.trim() || null,
      },
    });
  }

  async updateSupplier(branchId: string, id: string, dto: CreateSupplierDto) {
    const found = await this.prisma.supplier.findFirst({ where: { id, branchId } });
    if (!found) throw new NotFoundException('Supplier not found');
    return this.prisma.supplier.update({
      where: { id },
      data: {
        name: dto.name.trim(),
        phone: dto.phone?.trim() || null,
        note: dto.note?.trim() || null,
        ...(dto.isActive === undefined ? {} : { isActive: dto.isActive }),
      },
    });
  }

  /**
   * The branch's storage places, each saying which warehouse it is in.
   *
   * A cafe with one warehouse never notices; a cafe with a cellar as well as
   * a kitchen store would otherwise show a cook two lists of names with
   * nothing to tell them apart (card #138).
   */
  listPlaces(branchId: string) {
    return this.prisma.storagePlace.findMany({
      where: { branchId },
      include: {
        warehouse: { select: { id: true, nameEn: true, nameRu: true, nameTm: true } },
      },
      orderBy: [{ warehouse: { nameEn: 'asc' } }, { isDefault: 'desc' }, { nameEn: 'asc' }],
    });
  }

  /**
   * The warehouse a new shelf goes into (card #138).
   *
   * A branch always ends up with one: the migration gave every branch that
   * kept anything a «Warehouse», and a branch that kept nothing gets one the
   * first time somebody names a shelf. A cook should not have to create a
   * door before they can name a shelf.
   */
  private async defaultWarehouse(branchId: string): Promise<string> {
    const found = await this.prisma.warehouse.findFirst({
      where: { branchId, isActive: true },
      orderBy: { createdAt: 'asc' },
      select: { id: true },
    });
    if (found) return found.id;
    const branch = await this.prisma.branch.findUniqueOrThrow({
      where: { id: branchId },
      select: { tenantId: true },
    });
    const made = await this.prisma.warehouse.create({
      data: { branchId, tenantId: branch.tenantId, nameEn: 'Warehouse', nameRu: 'Склад', nameTm: 'Ammar' },
      select: { id: true },
    });
    return made.id;
  }

  async createPlace(branchId: string, dto: CreateStoragePlaceDto) {
    const first = (await this.prisma.storagePlace.count({ where: { branchId } })) === 0;
    return this.prisma.storagePlace.create({
      data: {
        branchId,
        warehouseId: await this.defaultWarehouse(branchId),
        nameEn: dto.nameEn.trim(),
        nameRu: dto.nameRu?.trim() || null,
        nameTm: dto.nameTm?.trim() || null,
        responsibleUserId: dto.responsibleUserId ?? null,
        // The first one a branch gets is where receiving lands by default.
        isDefault: first,
      },
    });
  }

  /**
   * Rename a place, hand it to somebody else, or close it.
   *
   * Which place is the default stays out of this: receiving lands there, and
   * moving that is a decision about where goods arrive, not a rename.
   */
  async updatePlace(branchId: string, id: string, dto: CreateStoragePlaceDto) {
    const found = await this.prisma.storagePlace.findFirst({ where: { id, branchId } });
    if (!found) throw new NotFoundException('Storage place not found');
    return this.prisma.storagePlace.update({
      where: { id },
      data: {
        nameEn: dto.nameEn.trim(),
        nameRu: dto.nameRu?.trim() || null,
        nameTm: dto.nameTm?.trim() || null,
        responsibleUserId: dto.responsibleUserId ?? null,
        ...(dto.isActive === undefined ? {} : { isActive: dto.isActive }),
      },
    });
  }

  // ----- recipes -----

  async getRecipe(branchId: string, ownerKind: string, ownerId: string) {
    const lines = await this.prisma.stockRecipeLine.findMany({
      where: { branchId, ownerKind: ownerKind as $Enums.StockRecipeOwner, ownerId },
      orderBy: { createdAt: 'asc' },
    });
    const costs = await this.averageCosts(branchId);
    const products = await this.prisma.stockProduct.findMany({
      where: { id: { in: lines.map((l) => l.productId) } },
      select: { id: true, nameEn: true, nameRu: true, nameTm: true, baseUnit: true, wastePercent: true },
    });
    const byId = new Map(products.map((p) => [p.id, p]));
    // Выход блюда — сумма нетто (граммы и миллилитры вместе, штуки отдельно).
    const yieldByUnit = { G: ZERO, ML: ZERO, PCS: ZERO } as Record<string, Prisma.Decimal>;
    for (const l of lines) {
      const unit = byId.get(l.productId)?.baseUnit;
      if (unit) yieldByUnit[unit] = yieldByUnit[unit].add(yieldOf(l));
    }
    return {
      ownerKind,
      ownerId,
      lines: lines.map((l) => ({
        ...l,
        wastePercent: wasteOf(l),
        product: byId.get(l.productId) ?? null,
        // Себестоимость — по брутто: платят за то, что сняли с полки.
        cost: (costs.get(l.productId) ?? ZERO).mul(l.grossQty),
      })),
      cost: lines.reduce((sum, l) => sum.add((costs.get(l.productId) ?? ZERO).mul(l.grossQty)), ZERO),
      yield: {
        grams: yieldByUnit.G.add(yieldByUnit.ML),
        pieces: yieldByUnit.PCS,
      },
    };
  }

  /**
   * Replace an owner's recipe with these lines.
   *
   * Replace rather than merge: a recipe is read as a whole, and a half-saved
   * one would deduct a half-dish at the next sale.
   */
  /**
   * The checks every recipe has to pass, wherever it is written from.
   *
   * Shared because a tech card is now also written while a dish is being
   * created (`MenuService.createDish`), and two copies of «is this product
   * even ours» is how one of them ends up laxer than the other.
   */
  async assertLinesUsable(branchId: string, lines: RecipeLineDto[]) {
    const ids = lines.map((l) => l.productId);
    if (new Set(ids).size !== ids.length) {
      throw new BadRequestException('The same product is in this recipe twice');
    }
    const known = await this.prisma.stockProduct.count({ where: { branchId, id: { in: ids } } });
    if (known !== new Set(ids).size) {
      throw new BadRequestException('A line points at a product this branch does not have');
    }
  }

  async setRecipe(branchId: string, dto: SetRecipeDto) {
    const ids = dto.lines.map((l) => l.productId);
    await this.assertLinesUsable(branchId, dto.lines);
    if (dto.ownerKind === 'PRODUCT') {
      await this.refuseCycle(branchId, dto.ownerId, ids);
    }

    await this.prisma.$transaction(async (tx) => {
      const nets = await this.netsFor(tx, branchId, dto.ownerKind, dto.ownerId, dto.lines);
      await tx.stockRecipeLine.deleteMany({
        where: { branchId, ownerKind: dto.ownerKind, ownerId: dto.ownerId },
      });
      for (const line of dto.lines) {
        await tx.stockRecipeLine.create({
          data: {
            branchId,
            ownerKind: dto.ownerKind,
            ownerId: dto.ownerId,
            productId: line.productId,
            grossQty: line.grossQty,
            netQty: nets.get(line.productId) ?? null,
          },
        });
      }
    });
    // What a dish takes off the shelf just changed, and with it which dishes
    // the branch can still make.
    this.availability.invalidate(branchId);
    return this.getRecipe(branchId, dto.ownerKind, dto.ownerId);
  }

  /**
   * The net each line of a recipe is saved with (see recipe-net.ts).
   *
   * Read before the old lines are deleted: a client that sends only gross —
   * the cashier app, an older cabinet — must not wipe the net a cook typed.
   */
  async netsFor(
    tx: Prisma.TransactionClient,
    branchId: string,
    ownerKind: string,
    ownerId: string | null,
    lines: IncomingLine[],
  ): Promise<Map<string, Prisma.Decimal | null>> {
    const previous = ownerId
      ? await tx.stockRecipeLine.findMany({
          where: { branchId, ownerKind: ownerKind as $Enums.StockRecipeOwner, ownerId },
          select: { productId: true, grossQty: true, netQty: true },
        })
      : [];
    const before = new Map(previous.map((l) => [l.productId, l]));
    const products = await tx.stockProduct.findMany({
      where: { branchId, id: { in: lines.map((l) => l.productId) } },
      select: { id: true, wastePercent: true },
    });
    const waste = new Map(products.map((p) => [p.id, p.wastePercent]));
    return new Map(
      lines.map((l) => [l.productId, resolveNet(l, before.get(l.productId), waste.get(l.productId))]),
    );
  }

  /**
   * A semi-finished good may not contain itself, at any depth.
   *
   * Marinade from kebab from marinade is not a recipe, it is a loop: the
   * deduction that follows it never finishes, and the cost of either is
   * undefined. Caught when the recipe is saved, where a person can still fix
   * it — not at the till, in front of a guest.
   */
  private async refuseCycle(branchId: string, ownerId: string, componentIds: string[]) {
    // `visited` only stops the walk going round other rings forever. The
    // owner is deliberately never put in it: marking it seen would make the
    // next level filter out the very product the walk is looking for, and the
    // loop would end quietly having found nothing.
    const visited = new Set<string>();
    let frontier = componentIds;
    while (frontier.length) {
      if (frontier.includes(ownerId)) {
        throw new BadRequestException('This recipe would contain itself');
      }
      const fresh = frontier.filter((id) => !visited.has(id));
      if (!fresh.length) return;
      fresh.forEach((id) => visited.add(id));
      const next = await this.prisma.stockRecipeLine.findMany({
        where: { branchId, ownerKind: 'PRODUCT', ownerId: { in: fresh } },
        select: { productId: true },
      });
      frontier = next.map((l) => l.productId);
    }
  }

  // ----- what things cost -----

  /**
   * The average a unit of each product has cost: the value that came in over
   * the quantity that came in.
   *
   * Read from the ledger rather than kept on the product — the same question
   * the cloud answers, so the two cannot drift.
   */
  async averageCosts(branchId: string): Promise<Map<string, Prisma.Decimal>> {
    const rows = await this.prisma.stockMovement.groupBy({
      by: ['productId'],
      where: { branchId, qtyDelta: { gt: 0 } },
      _sum: { qtyDelta: true, valueDelta: true },
    });
    const out = new Map<string, Prisma.Decimal>();
    for (const r of rows) {
      const qty = r._sum.qtyDelta ?? ZERO;
      if (qty.isZero()) continue;
      out.set(r.productId, (r._sum.valueDelta ?? ZERO).div(qty));
    }
    return out;
  }

  /** What each product's movements add up to. */
  async balances(branchId: string): Promise<Map<string, Prisma.Decimal>> {
    const rows = await this.prisma.stockMovement.groupBy({
      by: ['productId'],
      where: { branchId },
      _sum: { qtyDelta: true },
    });
    return new Map(rows.map((r) => [r.productId, r._sum.qtyDelta ?? ZERO]));
  }

  // ----- categories -----

  /**
   * Группы справочника филиала, в порядке, который поставило кафе.
   *
   * «Остальных» среди них нет: это не строка, а то, как списки читают
   * позицию с пустой группой.
   */
  listCategories(branchId: string, includeInactive = false) {
    return this.prisma.stockCategory.findMany({
      where: { branchId, ...(includeInactive ? {} : { isActive: true }) },
      orderBy: [{ sortOrder: 'asc' }, { nameEn: 'asc' }],
    });
  }

  createCategory(branchId: string, tenantId: string, dto: CreateStockCategoryDto) {
    return this.prisma.stockCategory.create({
      data: {
        branchId,
        tenantId,
        nameEn: dto.nameEn.trim(),
        nameRu: dto.nameRu?.trim() || null,
        nameTm: dto.nameTm?.trim() || null,
        sortOrder: dto.sortOrder ?? 0,
        ...(dto.isActive === undefined ? {} : { isActive: dto.isActive }),
      },
    });
  }

  async updateCategory(branchId: string, id: string, dto: CreateStockCategoryDto) {
    await this.ownedCategoryOrThrow(branchId, id);
    return this.prisma.stockCategory.update({
      where: { id },
      data: {
        nameEn: dto.nameEn.trim(),
        nameRu: dto.nameRu?.trim() || null,
        nameTm: dto.nameTm?.trim() || null,
        ...(dto.sortOrder === undefined ? {} : { sortOrder: dto.sortOrder }),
        ...(dto.isActive === undefined ? {} : { isActive: dto.isActive }),
      },
    });
  }

  /**
   * Группу выключают, а не удаляют, и позиции из неё не трогают: они остаются
   * при своём `category_id` и показываются в «Остальных», пока кафе не
   * разложит их заново. Включили группу обратно — позиции вернулись в неё все
   * сразу, чего не было бы, вычисти мы ссылки.
   */
  async retireCategory(branchId: string, id: string) {
    await this.ownedCategoryOrThrow(branchId, id);
    return this.prisma.stockCategory.update({ where: { id }, data: { isActive: false } });
  }

  private async ownedCategoryOrThrow(branchId: string, id: string) {
    const found = await this.prisma.stockCategory.findFirst({ where: { id, branchId } });
    if (!found) throw new NotFoundException('Category not found');
    return found;
  }

  /** Чужая группа на позиции — чужой склад в своём списке. Пусто — «Остальные». */
  private async ownedCategory(branchId: string, id?: string | null): Promise<string | null> {
    if (!id) return null;
    await this.ownedCategoryOrThrow(branchId, id);
    return id;
  }

  /**
   * Дом позиции — место этого же филиала. Пусто — «Без места».
   *
   * Права на место здесь не спрашиваем: это не операция, а карточка, и
   * назвать дом вправе тот же, кто ведёт справочник. Двигать товар — другой
   * ключ, и его проверяет сама операция.
   */
  private async ownedPlace(branchId: string, id?: string | null): Promise<string | null> {
    if (!id) return null;
    const found = await this.prisma.storagePlace.findFirst({ where: { id, branchId } });
    if (!found) throw new NotFoundException('Storage place not found');
    return id;
  }

  private async ownedProduct(branchId: string, id: string) {
    const found = await this.prisma.stockProduct.findFirst({ where: { id, branchId } });
    if (!found) throw new NotFoundException('Product not found');
    return found;
  }
}

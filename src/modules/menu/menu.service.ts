import { prepFromOldCashier } from '../public/guest-delay';
import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../common/prisma/prisma.service';
import { OrderEventsService } from '../realtime/order-events.service';
import { StockAvailabilityService } from '../stock/stock-availability.service';
import { orderTypesData } from '../stock/recipe-order-types';
import { StockCatalogService } from '../stock/stock-catalog.service';
import { httpFail } from '../../common/utils/http-fail';
import { imageUrl } from '../../common/utils/image-url';
import { RequestContext } from '../../common/types/request-context';
import {
  bestDishDiscount,
  bxgyDisplays,
  scheduleActive,
  DisplayPromo,
  categoryPromotions,
  dishOffer,
  NamedRef,
} from '../promotions/promotion-display';
import {
  assertFolderMove,
  assertNotFolders,
  OTHERS_FOLDER,
  planFolders,
} from './category-folders';
import {
  categoryIsEmpty,
  categoryNotEmptyMessage,
  planCategoryDelete,
} from './category-delete';
import { CreateCategoryDto } from './dto/create-category.dto';
import { UpdateCategoryDto } from './dto/update-category.dto';
import { CreateDishDto } from './dto/create-dish.dto';
import { UpdateDishDto } from './dto/update-dish.dto';
import { CreateExtraDto } from './dto/create-extra.dto';
import { UpdateExtraDto } from './dto/update-extra.dto';
import { CreateComboDto } from './dto/create-combo.dto';
import { UpdateComboDto } from './dto/update-combo.dto';
import { UpsertComboSlotDto } from './dto/upsert-combo-slot.dto';

/// The bucket dishes belonging to no category are shown in. Stable, so a
/// client can tell it from a real category and from one another run to the
/// next.
export const UNCATEGORIZED_CATEGORY_ID = 'uncategorized';

/// Which categories a dish belongs to.
///
/// A box keeps membership in `dish_categories`, where a dish may sit in
/// several. The cloud has only ever had one category per dish, in
/// `dishes.category_id`, and the cabinet writes nothing into the link table —
/// so a menu built there arrives here with every link missing. Read from the
/// links alone such a dish belongs nowhere, and the till drew the whole menu
/// as one flat `Uncategorized` heap. On prod that was 161 branches of 166 and
/// 29 442 dishes of 30 212: every cafe whose menu was imported or typed into
/// the cabinet rather than edited here.
///
/// The column stands in only when there are no links, rather than being added
/// to them. A dish that has links had its categories chosen on this box, and
/// the single column is then the older and narrower half of the pair — adding
/// it back would put a dish into a category someone had taken it out of.
export function dishCategoryIds(dish: {
  categoryId: string | null;
  dishCategories: { categoryId: string }[];
}): string[] {
  if (dish.dishCategories.length > 0) {
    return dish.dishCategories.map((dc) => dc.categoryId);
  }
  return dish.categoryId ? [dish.categoryId] : [];
}

const DISH_RESPONSE_INCLUDE = {
  dishesExtras: true,
  // Links to a deleted category are not links any more: sent back on the next
  // save of the dish they would only get the save refused.
  dishCategories: { where: { category: { deletedAt: null } } },
  image: true,
  variants: { orderBy: { sortOrder: 'asc' } },
} as const;

/// The order the cafe arranged its menu in.
///
/// The dish queries used to name no order at all, so Postgres returned rows
/// however it liked: the till's menu, the admin list and the guest tablet
/// could each show the same category in a different order, and dragging a
/// dish in the admin changed nothing anybody else could see. Name by name
/// after that, so two dishes left on the same number still come out the same
/// way twice.
const DISH_ORDER = [{ sortOrder: 'asc' as const }, { nameEn: 'asc' as const }];

/// A dish's portions, cheapest-looking first, with the money as a plain number
/// so a client never has to know about Decimal, and all three names so each
/// screen can print in its own language.
type VariantRow = {
  id: string;
  nameEn: string;
  nameRu: string | null;
  nameTm: string | null;
  priceDelta: unknown;
  sortOrder: number;
};

function toVariantResponses(variants: VariantRow[]) {
  return variants.map((v) => ({
    id: v.id,
    nameEn: v.nameEn,
    nameRu: v.nameRu,
    nameTm: v.nameTm,
    priceDelta: Number(v.priceDelta),
    sortOrder: v.sortOrder,
  }));
}

/// Portions as Prisma wants them for a create. The order they arrive in is the
/// order they are shown in, unless the caller numbers them itself.
function variantCreateRows(
  variants: { nameEn: string; nameRu?: string; nameTm?: string; priceDelta?: number; sortOrder?: number }[],
) {
  return variants.map((v, i) => ({
    nameEn: v.nameEn,
    nameRu: v.nameRu ?? null,
    nameTm: v.nameTm ?? null,
    priceDelta: v.priceDelta ?? 0,
    sortOrder: v.sortOrder ?? i,
  }));
}

@Injectable()
export class MenuService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly events: OrderEventsService,
    private readonly availability: StockAvailabilityService,
    private readonly catalog: StockCatalogService,
  ) {}

  /// Названия продуктов из техкарты блюда (или его порции), по порядку карты,
  /// без повторов. Ни количества, ни цены сюда не попадает.
  async composition(ctx: RequestContext, dishId: string, variantId?: string) {
    const dish = await this.prisma.dish.findFirst({
      where: { id: dishId, branchId: ctx.branchId },
      select: { id: true },
    });
    if (!dish) throw new NotFoundException('Dish not found');

    const lines = async (ownerKind: 'DISH' | 'DISH_SIZE', ownerId: string) =>
      this.prisma.stockRecipeLine.findMany({
        where: { branchId: ctx.branchId, ownerKind, ownerId },
        orderBy: { createdAt: 'asc' },
        select: { productId: true },
      });
    let recipe = variantId && /^[0-9a-f-]{36}$/i.test(variantId)
      ? await lines('DISH_SIZE', variantId)
      : [];
    if (recipe.length === 0) recipe = await lines('DISH', dish.id);

    const ids = [...new Set(recipe.map((l) => l.productId))];
    const products = await this.prisma.stockProduct.findMany({
      where: { id: { in: ids } },
      select: { id: true, nameEn: true, nameRu: true, nameTm: true },
    });
    const byId = new Map(products.map((p) => [p.id, p]));
    return {
      items: ids
        .map((id) => byId.get(id))
        .filter((p): p is NonNullable<typeof p> => p != null)
        .map((p) => ({ nameEn: p.nameEn, nameRu: p.nameRu, nameTm: p.nameTm })),
    };
  }

  // ---------------------------------------------------------------------
  // Categories
  // ---------------------------------------------------------------------

  async listCategories(ctx: RequestContext) {
    const categories = await this.prisma.category.findMany({
      where: { branchId: ctx.branchId, deletedAt: null },
      orderBy: { sortOrder: 'asc' },
      include: { image: true },
    });
    return categories.map((c) => this.withImageUrl(c));
  }

  async createCategory(ctx: RequestContext, dto: CreateCategoryDto) {
    if (dto.parentCategoryId) {
      await this.requireSameBranch('category', dto.parentCategoryId, ctx.branchId);
      assertFolderMove(dto, await this.folderFacts(dto.parentCategoryId, undefined));
    }
    const category = await this.prisma.category.create({
      data: { branchId: ctx.branchId, ...dto },
      include: { image: true, imageWide: true },
    });
    await this.settleFolders(ctx.branchId);
    return this.withImageUrl(category);
  }

  async updateCategory(ctx: RequestContext, id: string, dto: UpdateCategoryDto) {
    await this.findOwned('category', id, ctx.branchId);
    if (dto.parentCategoryId) {
      await this.requireSameBranch('category', dto.parentCategoryId, ctx.branchId);
      assertFolderMove({ id, ...dto }, await this.folderFacts(dto.parentCategoryId, id));
    }
    const category = await this.prisma.category.update({
      where: { id },
      data: dto,
      include: { image: true, imageWide: true },
    });
    await this.settleFolders(ctx.branchId);
    return this.withImageUrl(category);
  }


  /**
   * Приводит меню филиала к третьему правилу: если есть хоть одна папка,
   * наверху не остаётся ни одной категории — нераспределённые уходят в
   * «Другие».
   *
   * Вызывается после всего, что меняет родство: создания категории, смены
   * папки и удаления. Решение считает `planFolders`, здесь только запись.
   *
   * «Другие» узнаётся по признаку `is_auto_folder`, а не по имени: кафе
   * может звать её как угодно, кодом она останется той же. По имени это
   * сперва и делалось — и переименование заводило вторую свалку.
   */
  private async settleFolders(branchId: string): Promise<void> {
    const rows = await this.prisma.category.findMany({
      where: { branchId, isActive: true, deletedAt: null },
      select: { id: true, parentCategoryId: true, isAutoFolder: true },
    });
    const withFlag = rows.map((r) => ({
      id: r.id,
      parentCategoryId: r.parentCategoryId,
      isOthers: r.isAutoFolder,
    }));
    const plan = planFolders(withFlag);
    const others = withFlag.find((r) => r.isOthers) ?? null;

    if (plan.others === 'dissolve' && others) {
      await this.prisma.category.updateMany({
        where: { parentCategoryId: others.id },
        data: { parentCategoryId: null },
      });
    }
    if (plan.others !== 'keep' && others) {
      await this.prisma.category.delete({ where: { id: others.id } });
      return;
    }
    if (plan.sweep.length === 0) return;

    const folderId =
      others?.id ??
      (
        await this.prisma.category.create({
          data: {
            branchId,
            ...OTHERS_FOLDER,
            isAutoFolder: true,
            // В конец: это свалка для нераспределённого, а не первое, что
            // кафе хочет показать гостю.
            sortOrder: rows.length + 1,
          },
          select: { id: true },
        })
      ).id;

    await this.prisma.category.updateMany({
      where: { id: { in: plan.sweep } },
      data: { parentCategoryId: folderId },
    });
  }

  /**
   * The two rows a folder move turns on: what the intended parent already is,
   * and whether the category being moved is itself a folder.
   */
  private async folderFacts(parentId: string, id: string | undefined) {
    const [parent, childCount] = await Promise.all([
      this.prisma.category.findUnique({
        where: { id: parentId },
        select: {
          parentCategoryId: true,
          // A deleted dish keeps its links and must not hold the category.
          _count: { select: { dishCategories: { where: { dish: { deletedAt: null } } } } },
        },
      }),
      id ? this.prisma.category.count({ where: { parentCategoryId: id, deletedAt: null } }) : Promise.resolve(0),
    ]);
    return {
      parentHasParent: parent?.parentCategoryId != null,
      parentDishCount: parent?._count.dishCategories ?? 0,
      childCount,
    };
  }

  /** A dish may not hang on a folder — rule 2, read from the dish's side. */
  private async refuseFolders(categoryIds: string[] | undefined) {
    if (!categoryIds?.length) return;
    const folders = await this.prisma.category.findMany({
      where: { parentCategoryId: { in: categoryIds }, deletedAt: null },
      select: { parentCategoryId: true },
      distinct: ['parentCategoryId'],
    });
    assertNotFolders(folders.map((f) => f.parentCategoryId!).filter(Boolean));
  }

  /**
   * Delete, not hide: the category leaves every screen, and only the row stays
   * so old orders and reports can still read its name. A folder goes with its
   * categories, a category with its dishes and combos — except those that also
   * sit in another live category (`planCategoryDelete`, same rule as the cloud).
   *
   * `withContents`:
   *  - `true`   the person saw what is inside and confirmed;
   *  - `false`  the client believes it is empty — 409 if it no longer is;
   *  - absent   a till from before this: an empty one is deleted, a non-empty
   *             one is only hidden, which is what that till has always got.
   *
   * Repeating the request is fine: a deleted category answers `ok` with zeros.
   */
  async deleteCategory(ctx: RequestContext, id: string, withContents?: boolean) {
    const none = { ok: true, deleted: true, categories: 0, dishes: 0, combos: 0 };
    const row = await this.prisma.category.findUnique({
      where: { id },
      select: { branchId: true, deletedAt: true },
    });
    if (!row || row.branchId !== ctx.branchId) throw new NotFoundException('category not found');
    if (row.deletedAt) return none;

    const result = await this.prisma.$transaction(
      async (tx) => {
        const live = await tx.category.findMany({
          where: { branchId: ctx.branchId, deletedAt: null },
          select: { id: true, parentCategoryId: true },
        });
        const inside = [id, ...live.filter((c) => c.parentCategoryId === id).map((c) => c.id)];
        const dishes = await tx.dish.findMany({
          where: {
            branchId: ctx.branchId,
            deletedAt: null,
            OR: [
              { categoryId: { in: inside } },
              { dishCategories: { some: { categoryId: { in: inside } } } },
            ],
          },
          select: { id: true, categoryId: true, dishCategories: { select: { categoryId: true } } },
          orderBy: DISH_ORDER,
        });
        const combos = await tx.combo.findMany({
          where: {
            branchId: ctx.branchId,
            deletedAt: null,
            comboCategories: { some: { categoryId: { in: inside } } },
          },
          select: { id: true, comboCategories: { select: { categoryId: true } } },
        });
        const plan = planCategoryDelete(
          id,
          live,
          // The categories the till shows the dish in, as everywhere here.
          dishes.map((d) => ({ id: d.id, primary: d.categoryId, categoryIds: dishCategoryIds(d) })),
          combos.map((c) => ({ id: c.id, categoryIds: c.comboCategories.map((x) => x.categoryId) })),
        );
        if (!withContents && !categoryIsEmpty(plan)) {
          if (withContents === false) httpFail(409, categoryNotEmptyMessage(plan));
          await tx.category.update({ where: { id }, data: { isActive: false } });
          return { ...none, deleted: false };
        }

        const deletedAt = new Date();
        // is_active too: whoever does not know deleted_at yet has to see the
        // category hidden, as it always did.
        await tx.category.updateMany({
          where: { id: { in: plan.categories }, deletedAt: null },
          data: { deletedAt, isActive: false },
        });
        await tx.dish.updateMany({
          where: { id: { in: plan.dishes }, deletedAt: null },
          data: { deletedAt },
        });
        await tx.combo.updateMany({
          where: { id: { in: plan.combos }, deletedAt: null },
          data: { deletedAt },
        });
        // What stays elsewhere only loses its links to what is gone. A deleted
        // dish keeps its category: reports still name it.
        await tx.dishCategory.deleteMany({
          where: {
            dishId: { in: plan.keptDishes.map((d) => d.id) },
            categoryId: { in: plan.categories },
          },
        });
        for (const d of plan.keptDishes) {
          if (d.primary) await tx.dish.update({ where: { id: d.id }, data: { categoryId: d.primary } });
        }
        await tx.comboCategory.deleteMany({
          where: {
            comboId: { in: plan.keptCombos.map((c) => c.id) },
            categoryId: { in: plan.categories },
          },
        });
        return {
          ok: true,
          deleted: true,
          categories: plan.categories.length,
          dishes: plan.dishes.length,
          combos: plan.combos.length,
        };
      },
      { timeout: 30_000 },
    );
    // Удалили последнюю настоящую папку — «Другие» больше не нужна, меню
    // возвращается к плоскому виду.
    await this.settleFolders(ctx.branchId);
    // Every screen in the cafe sells from this menu, and a deleted dish must
    // not wait on them for the next reload.
    this.events.menuChanged(ctx.branchId);
    return result;
  }

  // ---------------------------------------------------------------------
  // Dishes
  // ---------------------------------------------------------------------

  async listDishes(ctx: RequestContext) {
    const dishes = await this.prisma.dish.findMany({
      where: { branchId: ctx.branchId, deletedAt: null },
      include: DISH_RESPONSE_INCLUDE,
      orderBy: DISH_ORDER,
    });
    const carded = await this.dishesWithACard(
      ctx.branchId,
      dishes.map((d) => d.id),
    );
    const extras = await this.extraStationsByDish(
      ctx.branchId,
      dishes.map((d) => d.id),
    );
    return dishes.map((d) => this.toDishResponse(d, carded.has(d.id), extras.get(d.id)));
  }

  async createDish(ctx: RequestContext, dto: CreateDishDto) {
    const { extraIds, categoryIds, variants, recipe, extraStationIds, ...fields } = dto;
    await this.requireAllSameBranch('category', categoryIds, ctx.branchId);
    await this.refuseFolders(categoryIds);
    if (fields.kitchenStationId) {
      await this.requireSameBranch('kitchenStation', fields.kitchenStationId, ctx.branchId);
    }
    const extraStations = (extraStationIds ?? []).filter((id) => id !== fields.kitchenStationId);
    if (extraStations.length) {
      await this.requireAllSameBranch('kitchenStation', extraStations, ctx.branchId);
    }
    if (extraIds?.length) await this.requireAllSameBranch('extra', extraIds, ctx.branchId);

    // Техкарта обязательна там, где филиал ведёт склад. Где не ведёт —
    // блюдо живёт и без неё: требовать учёта у того, кто его не просил,
    // значит не пускать кафе завести блюдо ради склада, которого нет.
    //
    // Проверяется до любой записи, чтобы отказанная карта не оставила после
    // себя блюдо, которого никто не просил.
    const branch = await this.prisma.branch.findUnique({
      where: { id: ctx.branchId },
      select: { stockEnabled: true },
    });
    if (branch?.stockEnabled === true && !recipe?.length) {
      throw new BadRequestException(
        'Этот филиал ведёт склад: у блюда должна быть техкарта. ' +
          'Укажите, что одна порция снимает с полки, или выключите склад в настройках филиала',
      );
    }
    if (recipe?.length) await this.catalog.assertLinesUsable(ctx.branchId, recipe);

    const dish = await this.prisma.$transaction(async (tx) => {
      const created = await tx.dish.create({
        data: {
          branchId: ctx.branchId,
          ...fields,
          dishCategories: { create: categoryIds.map((categoryId) => ({ categoryId })) },
          // The cloud's half of the pair, written here too. The cabinet and
          // the guest site read only this column and know nothing of the link
          // table, so a dish created on a till and left out of it would be
          // uncategorized there — the same fault this release fixes, pointing
          // the other way. The first category sent is the primary one: it is
          // the one whoever filled the form picked first.
          categoryId: categoryIds[0] ?? null,
          dishesExtras: extraIds?.length
            ? { create: extraIds.map((extraId) => ({ extraId })) }
            : undefined,
          variants: variants?.length ? { create: variantCreateRows(variants) } : undefined,
        },
        include: DISH_RESPONSE_INCLUDE,
      });
      if (extraStations.length) {
        await tx.dishKitchenStation.createMany({
          data: extraStations.map((kitchenStationId) => ({
            dishId: created.id,
            kitchenStationId,
            branchId: ctx.branchId,
          })),
        });
      }
      const nets = recipe?.length
        ? await this.catalog.netsFor(tx, ctx.branchId, 'DISH', null, recipe)
        : new Map();
      const types: Map<string, string[]> = recipe?.length
        ? await this.catalog.orderTypesFor(tx, ctx.branchId, 'DISH', null, recipe)
        : new Map();
      for (const line of recipe ?? []) {
        await tx.stockRecipeLine.create({
          data: {
            branchId: ctx.branchId,
            ownerKind: 'DISH',
            ownerId: created.id,
            productId: line.productId,
            grossQty: line.grossQty,
            netQty: nets.get(line.productId) ?? null,
            ...orderTypesData(types.get(line.productId) ?? []),
          },
        });
      }
      return created;
    });

    // A new dish changes what the branch can still make.
    this.availability.invalidate(ctx.branchId);
    // Written in the same transaction a line above: there is no need to ask.
    return this.toDishResponse(dish, true, extraStations);
  }

  async updateDish(ctx: RequestContext, id: string, dto: UpdateDishDto, opts: { staffClient?: boolean } = {}) {
    await this.findOwned('dish', id, ctx.branchId);
    const { extraIds, categoryIds, variants, extraStationIds, ...fields } = dto;
    // #170: касса старой сборки видит время с запасом и шлёт его назад.
    if (fields.prepMinutes != null && !opts.staffClient) {
      const [stored, branch] = await Promise.all([
        this.prisma.dish.findUnique({ where: { id }, select: { prepMinutes: true } }),
        this.prisma.branch.findUnique({ where: { id: ctx.branchId }, select: { delayPercent: true } }),
      ]);
      fields.prepMinutes = prepFromOldCashier(fields.prepMinutes, stored?.prepMinutes ?? null, branch?.delayPercent) ?? undefined;
    }
    if (categoryIds) {
      await this.requireAllSameBranch('category', categoryIds, ctx.branchId);
      await this.refuseFolders(categoryIds);
      await this.prisma.dishCategory.deleteMany({ where: { dishId: id } });
    }
    if (fields.kitchenStationId) {
      await this.requireSameBranch('kitchenStation', fields.kitchenStationId, ctx.branchId);
    }
    if (extraIds) await this.requireAllSameBranch('extra', extraIds, ctx.branchId);
    if (extraStationIds?.length) {
      await this.requireAllSameBranch('kitchenStation', extraStationIds, ctx.branchId);
    }

    if (extraIds) {
      await this.prisma.dishExtra.deleteMany({ where: { dishId: id } });
    }
    // Replace-all, like the other two lists. Sending [] takes every portion
    // away, which is how a dish stops being sold by size.
    if (variants) {
      await this.prisma.dishVariant.deleteMany({ where: { dishId: id } });
    }
    const dish = await this.prisma.dish.update({
      where: { id },
      data: {
        ...fields,
        dishCategories: categoryIds
          ? { create: categoryIds.map((categoryId) => ({ categoryId })) }
          : undefined,
        // Moved with the links, never on its own: a request that says nothing
        // about categories leaves both halves alone.
        categoryId: categoryIds ? (categoryIds[0] ?? null) : undefined,
        dishesExtras: extraIds ? { create: extraIds.map((extraId) => ({ extraId })) } : undefined,
        variants: variants?.length ? { create: variantCreateRows(variants) } : undefined,
      },
      include: DISH_RESPONSE_INCLUDE,
    });
    await this.settleExtraStations(ctx.branchId, dish, extraStationIds);
    return this.oneDishResponse(ctx.branchId, dish);
  }

  /// Where else a dish prints, besides its main station (card #176).
  ///
  /// `undefined` — the request said nothing about it, which is what a till
  /// from before #176 sends — leaves the list alone, except that the main
  /// station is never also an extra one: moving a dish onto one of its
  /// extra stations takes that station off the list. Otherwise the list is
  /// replaced, link by link, so a link that stays is not rewritten and the
  /// other side is sent only what changed.
  private async settleExtraStations(
    branchId: string,
    dish: { id: string; kitchenStationId: string },
    wanted: string[] | undefined,
  ) {
    const now = await this.prisma.dishKitchenStation.findMany({
      where: { dishId: dish.id },
      select: { kitchenStationId: true },
    });
    const have = new Set(now.map((l) => l.kitchenStationId));
    const want = new Set(
      (wanted ?? [...have]).filter((id) => id !== dish.kitchenStationId),
    );
    const drop = [...have].filter((id) => !want.has(id));
    const add = [...want].filter((id) => !have.has(id));
    if (drop.length === 0 && add.length === 0) return;
    await this.prisma.$transaction([
      this.prisma.dishKitchenStation.deleteMany({
        where: { dishId: dish.id, kitchenStationId: { in: drop } },
      }),
      this.prisma.dishKitchenStation.createMany({
        data: add.map((kitchenStationId) => ({ dishId: dish.id, kitchenStationId, branchId })),
        skipDuplicates: true,
      }),
    ]);
  }

  /// The extra stations of these dishes (card #176), by dish, oldest first.
  private async extraStationsByDish(
    branchId: string,
    dishIds: string[],
  ): Promise<Map<string, string[]>> {
    const out = new Map<string, string[]>();
    if (dishIds.length === 0) return out;
    const links = await this.prisma.dishKitchenStation.findMany({
      where: { branchId, dishId: { in: dishIds } },
      select: { dishId: true, kitchenStationId: true },
      orderBy: { createdAt: 'asc' },
    });
    for (const l of links) out.set(l.dishId, [...(out.get(l.dishId) ?? []), l.kitchenStationId]);
    return out;
  }

  async addDishCategories(ctx: RequestContext, dishId: string, categoryIds: string[]) {
    await this.findOwned('dish', dishId, ctx.branchId);
    await this.requireAllSameBranch('category', categoryIds, ctx.branchId);

    await this.prisma.dishCategory.createMany({
      data: categoryIds.map((categoryId) => ({ dishId, categoryId })),
      skipDuplicates: true,
    });
    // Only when nothing claims the column yet. Adding a dish to one more
    // category must not move the primary one the cafe already settled on —
    // that is what the cabinet and the guest site would show instead.
    await this.prisma.dish.updateMany({
      where: { id: dishId, categoryId: null },
      data: { categoryId: categoryIds[0] ?? null },
    });

    const dish = await this.prisma.dish.findUniqueOrThrow({
      where: { id: dishId },
      include: DISH_RESPONSE_INCLUDE,
    });
    if (dish.dishCategories.length === 0) {
      httpFail(400, 'Dish must belong to at least one category');
    }
    return this.oneDishResponse(ctx.branchId, dish);
  }

  async addCategoryDishes(ctx: RequestContext, categoryId: string, dishIds: string[]) {
    await this.findOwned('category', categoryId, ctx.branchId);
    await this.requireAllSameBranch('dish', dishIds, ctx.branchId);

    await this.prisma.dishCategory.createMany({
      data: dishIds.map((dishId) => ({ dishId, categoryId })),
      skipDuplicates: true,
    });
    // Same rule from the category's side: fill the cloud's column for the
    // dishes that have none, leave the ones that already have a primary.
    await this.prisma.dish.updateMany({
      where: { id: { in: dishIds }, categoryId: null },
      data: { categoryId },
    });

    const dishes = await this.prisma.dish.findMany({
      where: { id: { in: dishIds }, branchId: ctx.branchId, deletedAt: null },
      include: DISH_RESPONSE_INCLUDE,
    });
    const carded = await this.dishesWithACard(
      ctx.branchId,
      dishes.map((d) => d.id),
    );
    const extras = await this.extraStationsByDish(
      ctx.branchId,
      dishes.map((d) => d.id),
    );
    return dishes.map((d) => this.toDishResponse(d, carded.has(d.id), extras.get(d.id)));
  }

  async deleteDish(ctx: RequestContext, id: string) {
    const dish = await this.prisma.dish.findUnique({ where: { id } });
    if (!dish || dish.branchId !== ctx.branchId) throw new NotFoundException('dish not found');
    // A repeat of the same request: gone is gone, and its date stays.
    if (dish.deletedAt) return dish;
    const gone = await this.prisma.dish.update({ where: { id }, data: { deletedAt: new Date() } });
    this.events.menuChanged(ctx.branchId);
    return gone;
  }

  async setDishActive(ctx: RequestContext, id: string, isActive: boolean) {
    await this.findOwned('dish', id, ctx.branchId);
    const dish = await this.prisma.dish.update({
      where: { id },
      data: { isActive },
      include: DISH_RESPONSE_INCLUDE,
    });
    // Every screen in the cafe sells from this menu. A dish put back by the
    // manager has to reappear on the tablets as fast as one taken off by
    // the kitchen disappears, or the two halves of the same switch behave
    // differently.
    this.events.menuChanged(ctx.branchId);
    return this.oneDishResponse(ctx.branchId, dish);
  }

  async setComboActive(ctx: RequestContext, id: string, isActive: boolean) {
    await this.findOwned('combo', id, ctx.branchId);
    const combo = await this.prisma.combo.update({
      where: { id },
      data: { isActive },
      include: {
        slots: {
          include: {
            options: {
              include: {
                dish: {
                  include: {
                    image: true,
                    dishesExtras: { include: { extra: true } },
          imageWide: true,
                  },
                },
              },
            },
          },
          orderBy: { sortOrder: 'asc' },
        },
        comboCategories: true,
        image: true,
      },
    });
    return this.toComboResponse(combo);
  }

  async setCategoryActive(ctx: RequestContext, id: string, isActive: boolean) {
    await this.findOwned('category', id, ctx.branchId);
    const category = await this.prisma.category.update({
      where: { id },
      data: { isActive },
      include: { image: true },
    });
    return this.withImageUrl(category);
  }

  // ---------------------------------------------------------------------
  // Extras
  // ---------------------------------------------------------------------

  listExtras(ctx: RequestContext) {
    return this.prisma.extra
      .findMany({ where: { branchId: ctx.branchId } });
  }

  /**
   * Дополнение — такая же порция со склада, как блюдо.
   *
   * Шот сиропа, кусок сыра, вторая котлета: за каждым стоят продукты, и
   * проданное без техкарты не списывается никогда. Полка расходится с того
   * дня, как дополнение завели, и узнают об этом на инвентаризации (Расул,
   * 21 дек 2026: «дополнение без техкарты тоже нельзя было создать»).
   *
   * Правило то же, что у блюда, и ровно там же: где филиал ведёт склад —
   * карта обязательна; где не ведёт — дополнение живёт и без неё.
   */
  async createExtra(ctx: RequestContext, dto: CreateExtraDto) {
    const { recipe, ...fields } = dto;
    const branch = await this.prisma.branch.findUnique({
      where: { id: ctx.branchId },
      select: { stockEnabled: true },
    });
    if (branch?.stockEnabled === true && !recipe?.length) {
      throw new BadRequestException(
        'Этот филиал ведёт склад: у дополнения должна быть техкарта. ' +
          'Укажите, что одна порция снимает с полки, или выключите склад в настройках филиала',
      );
    }
    if (recipe?.length) await this.catalog.assertLinesUsable(ctx.branchId, recipe);

    const extra = await this.prisma.$transaction(async (tx) => {
      const created = await tx.extra.create({
        data: { branchId: ctx.branchId, ...fields },
      });
      const nets = recipe?.length
        ? await this.catalog.netsFor(tx, ctx.branchId, 'EXTRA', null, recipe)
        : new Map();
      const types: Map<string, string[]> = recipe?.length
        ? await this.catalog.orderTypesFor(tx, ctx.branchId, 'EXTRA', null, recipe)
        : new Map();
      for (const line of recipe ?? []) {
        await tx.stockRecipeLine.create({
          data: {
            branchId: ctx.branchId,
            ownerKind: 'EXTRA',
            ownerId: created.id,
            productId: line.productId,
            grossQty: line.grossQty,
            netQty: nets.get(line.productId) ?? null,
            ...orderTypesData(types.get(line.productId) ?? []),
          },
        });
      }
      return created;
    });

    // Новое дополнение меняет то, что филиал ещё может приготовить.
    this.availability.invalidate(ctx.branchId);
    return extra;
  }

  async updateExtra(ctx: RequestContext, id: string, dto: UpdateExtraDto) {
    await this.findOwned('extra', id, ctx.branchId);
    return this.prisma.extra
      .update({ where: { id }, data: dto });
  }

  async deleteExtra(ctx: RequestContext, id: string) {
    await this.findOwned('extra', id, ctx.branchId);
    return this.prisma.extra.update({ where: { id }, data: { isActive: false } });
  }

  // ---------------------------------------------------------------------
  // Combos
  // ---------------------------------------------------------------------

  async listCombos(ctx: RequestContext) {
    const combos = await this.prisma.combo.findMany({
      where: { branchId: ctx.branchId, deletedAt: null },
      include: {
        slots: {
          include: {
            options: {
              include: {
                dish: {
                  include: {
                    image: true,
                    dishesExtras: { include: { extra: true } },
          imageWide: true,
                  },
                },
              },
            },
          },
          orderBy: { sortOrder: 'asc' },
        },
        comboCategories: true,
        image: true,
      },
    });
    return combos.map((c) => this.toComboResponse(c));
  }

  async createCombo(ctx: RequestContext, dto: CreateComboDto) {
    const dishIds = dto.slots.flatMap((s) => s.options.map((o) => o.dishId));
    await this.requireAllSameBranch('dish', dishIds, ctx.branchId);
    if (dto.categoryIds?.length) {
      await this.requireAllSameBranch('category', dto.categoryIds, ctx.branchId);
    }

    const combo = await this.prisma.combo.create({
      data: {
        branchId: ctx.branchId,
        nameEn: dto.nameEn,
        nameRu: dto.nameRu,
        nameTm: dto.nameTm,
        basePrice: dto.basePrice,
        descriptionEn: dto.descriptionEn,
        descriptionRu: dto.descriptionRu,
        descriptionTm: dto.descriptionTm,
        imageId: dto.imageId,
        imageWideId: dto.imageWideId,
        slots: {
          create: dto.slots.map((slot) => ({
            nameEn: slot.nameEn,
            nameRu: slot.nameRu,
            nameTm: slot.nameTm,
            quantity: slot.quantity,
            minSelection: slot.minSelection,
            maxSelection: slot.maxSelection,
            isRequired: slot.isRequired,
            sortOrder: slot.sortOrder,
            options: { create: slot.options },
          })),
        },
        comboCategories: dto.categoryIds?.length
          ? { create: dto.categoryIds.map((categoryId) => ({ categoryId })) }
          : undefined,
      },
      include: {
        slots: {
          include: {
            options: {
              include: {
                dish: {
                  include: {
                    image: true,
                    dishesExtras: { include: { extra: true } },
          imageWide: true,
                  },
                },
              },
            },
          },
        },
        comboCategories: true,
        image: true,
      },
    });
    return this.toComboResponse(combo);
  }

  async updateCombo(ctx: RequestContext, id: string, dto: UpdateComboDto) {
    await this.findOwned('combo', id, ctx.branchId);
    const { categoryIds, ...fields } = dto;
    if (categoryIds) {
      await this.requireAllSameBranch('category', categoryIds, ctx.branchId);
      // Replace-all, not diffed/merged — same convention as combo slot options.
      await this.prisma.comboCategory.deleteMany({ where: { comboId: id } });
    }

    const combo = await this.prisma.combo.update({
      where: { id },
      data: {
        ...fields,
        comboCategories: categoryIds?.length
          ? { create: categoryIds.map((categoryId) => ({ categoryId })) }
          : undefined,
      },
      include: {
        slots: {
          include: {
            options: {
              include: {
                dish: {
                  include: {
                    image: true,
                    dishesExtras: { include: { extra: true } },
          imageWide: true,
                  },
                },
              },
            },
          },
        },
        comboCategories: true,
        image: true,
      },
    });
    return this.toComboResponse(combo);
  }

  async deleteCombo(ctx: RequestContext, id: string) {
    await this.findOwned('combo', id, ctx.branchId);
    return this.prisma.combo.update({ where: { id }, data: { deletedAt: new Date() } });
  }

  async upsertComboSlot(
    ctx: RequestContext,
    comboId: string,
    dto: UpsertComboSlotDto & { id?: string },
  ) {
    await this.findOwned('combo', comboId, ctx.branchId);
    const dishIds = dto.options.map((o) => o.dishId);
    await this.requireAllSameBranch('dish', dishIds, ctx.branchId);

    return this.prisma.$transaction(async (tx) => {
      let slotId = dto.id;
      const slotFields = {
        nameEn: dto.nameEn,
        nameRu: dto.nameRu,
        nameTm: dto.nameTm,
        quantity: dto.quantity,
        minSelection: dto.minSelection,
        maxSelection: dto.maxSelection,
        isRequired: dto.isRequired,
        sortOrder: dto.sortOrder,
      };

      if (slotId) {
        const existing = await tx.comboSlot.findUnique({ where: { id: slotId } });
        if (!existing || existing.comboId !== comboId) {
          httpFail(400, 'Slot does not belong to this combo');
        }
        await tx.comboSlot.update({ where: { id: slotId }, data: slotFields });
      } else {
        const created = await tx.comboSlot.create({ data: { comboId, ...slotFields } });
        slotId = created.id;
      }

      // Replace options wholesale — not diffed/merged.
      await tx.comboSlotOption.deleteMany({ where: { comboSlotId: slotId } });
      await tx.comboSlotOption.createMany({
        data: dto.options.map((o) => ({ ...o, comboSlotId: slotId! })),
      });

      const slot = await tx.comboSlot.findUniqueOrThrow({
        where: { id: slotId },
        include: {
          options: {
            include: {
              dish: {
                include: {
                  image: true,
                  dishesExtras: { include: { extra: true } },
          imageWide: true,
                },
              },
            },
          },
        },
      });
      return {
        ...slot,
        options: slot.options.map((o) => ({
          ...o,
          dish: this.toComboOptionDish(o.dish),
        })),
      };
    });
  }

  async deleteComboSlot(ctx: RequestContext, comboId: string, slotId: string) {
    await this.findOwned('combo', comboId, ctx.branchId);
    const slot = await this.prisma.comboSlot.findUnique({ where: { id: slotId } });
    if (!slot || slot.comboId !== comboId) {
      httpFail(400, 'Slot does not belong to this combo');
    }
    return this.prisma.comboSlot.delete({ where: { id: slotId } });
  }

  // ---------------------------------------------------------------------
  // Catalog
  // ---------------------------------------------------------------------

  /// Public tablet detail: resolve one id as either an active dish or combo.
  /// Same shape pieces as getCatalog (extras nested on dishes / combo options).
  async getPublicMenuItem(ctx: RequestContext, id: string) {
    const dish = await this.prisma.dish.findFirst({
      where: {
        id,
        branchId: ctx.branchId,
        isActive: true,
        deletedAt: null,
        isComboOnly: false,
      },
      include: {
        dishesExtras: { include: { extra: true } },
        dishCategories: true,
        image: true,
        imageWide: true,
      },
    });

    if (dish) {
      const { dishesExtras, dishCategories, image, imageWide, ...rest } = dish;
      return {
        itemType: 'DISH' as const,
        ...rest,
        categoryIds: dishCategoryIds({ ...rest, dishCategories }),
        // Оба адреса: выбирает тот, кто рисует.
        imageUrl: imageUrl(image),
        imageWideUrl: imageUrl(imageWide),
        extras: dishesExtras.filter((de) => de.extra.isActive).map((de) => de.extra),
      };
    }

    const combo = await this.prisma.combo.findFirst({
      where: {
        id,
        branchId: ctx.branchId,
        isActive: true,
        deletedAt: null,
      },
      include: {
        slots: {
          include: {
            options: {
              include: {
                dish: {
                  include: {
                    image: true,
                    dishesExtras: { include: { extra: true } },
          imageWide: true,
                  },
                },
              },
            },
          },
          orderBy: { sortOrder: 'asc' },
        },
        comboCategories: true,
        image: true,
      },
    });

    if (combo) {
      return { itemType: 'COMBO' as const, ...this.toComboResponse(combo) };
    }

    throw new NotFoundException('Menu item not found');
  }

  /// Nested for the ordering UI: categories carry their own dishes (each
  /// with extras as full objects) AND their own combos — a dish/combo can
  /// belong to several categories, so it's grouped into every one of them.
  /// The flat top-level `combos` list stays too (see toComboResponse),
  /// since a combo could belong to zero categories and would otherwise be
  /// undiscoverable.
  async getCatalog(ctx: RequestContext) {
    const [branch, page, categories, dishes, combos, promotions, short] = await Promise.all([
      // What the cafe looks like, carried with the menu it belongs to. The
      // guest tablet caches the catalogue whole and opens from that cache
      // with the router unplugged, so its appearance has to travel the same
      // road as its dishes — anything fetched separately is a blank screen on
      // the morning the box is off.
      this.prisma.branch.findUnique({
        where: { id: ctx.branchId },
        select: { themeColor: true, secondColor: true },
      }),
      // What the cafe chose in «Внешний вид», as the cloud sanitised and
      // stored it. Passed through rather than picked apart: every knob added
      // later — the theme, the shape of a card, where the categories sit —
      // is a key in this object, and a box that forwards the whole of it
      // never needs changing again for one.
      this.prisma.branchPageSettings.findUnique({
        where: { branchId: ctx.branchId },
        select: { settings: true },
      }),
      this.prisma.category.findMany({
        where: { branchId: ctx.branchId, isActive: true, deletedAt: null },
        orderBy: { sortOrder: 'asc' },
        include: { image: true, imageWide: true },
      }),
      this.prisma.dish.findMany({
        where: { branchId: ctx.branchId, isActive: true, deletedAt: null },
        include: {
          dishesExtras: { include: { extra: true } },
          imageWide: true,
          dishCategories: true,
          image: true,
          variants: { orderBy: { sortOrder: 'asc' } },
        },
        orderBy: DISH_ORDER,
      }),
      this.prisma.combo.findMany({
        where: { branchId: ctx.branchId, isActive: true, deletedAt: null },
        include: {
          slots: {
            include: {
              options: {
                include: {
                  dish: {
                    include: {
                      image: true,
                      imageWide: true,
                      dishesExtras: { include: { extra: true } },
                    },
                  },
                },
              },
            },
            orderBy: { sortOrder: 'asc' },
          },
          comboCategories: true,
          image: true,
        },
      }),
      this.prisma.promotion.findMany({
        where: { branchId: ctx.branchId, isActive: true },
        include: { targets: true },
      }),
      // What the ledger says the kitchen has run out of (card #115).
      this.availability.shortOfStock(ctx.branchId),
    ]);

    // Display-only promotions active right now (by schedule) — used to badge
    // dish cards and list buy_x_get_y offers per category.
    const now = new Date();
    const activePromos = (promotions as unknown as DisplayPromo[]).filter((p) =>
      scheduleActive(p, now),
    );

    const categoriesWithImage = categories.map((c) => this.withImageUrl(c));

    const dishesWithExtras = dishes.map((dish) => {
      const { dishesExtras, dishCategories, image, imageWide, variants, ...rest } = dish;
      const categoryIds = dishCategoryIds({ ...rest, dishCategories });
      return {
        ...rest,
        categoryIds,
        // Оба адреса: выбирает тот, кто рисует.
        imageUrl: imageUrl(image),
        imageWideUrl: imageUrl(imageWide),
        // The sizes this dish is sold in. Empty for a dish sold one way only;
        // where there are any, the till must make the guest pick one.
        variants: toVariantResponses(variants),
        // Not a flag anybody sets: the dish is orderable while its tech card's
        // products are on the shelf, and it comes back by itself when a
        // delivery lands, because the ledger's answer changed.
        isAvailable: !short.dishes.has(rest.id),
        extras: dishesExtras
          .filter((de) => de.extra.isActive)
          // «Double cheese» is food too — without cheese it is not on offer.
          .map((de) => ({ ...de.extra, isAvailable: !short.extras.has(de.extra.id) })),
        // Display-only discount badge (null when nothing applies right now).
        discount: bestDishDiscount(rest.price, rest.id, categoryIds, activePromos),
        // A buy-x-get-y the dish counts towards. Changes no price — the badge
        // is the whole point, because without it nothing on the card says the
        // third one is free.
        offer: dishOffer(rest.id, categoryIds, activePromos),
      };
    });
    // A dish the kitchen has run out of must not go on being offered inside
    // a combo. The order would be refused at the till — `buildComboSlots`
    // checks the option's own dish — so offering it is only a way of
    // wasting a guest's choice. Same two rules the server applies to its
    // own menu: drop the option, then drop a combo left with a required
    // slot nobody can fill.
    const combosWithCategoryIds = combos
      .map((c) => ({
        ...c,
        slots: c.slots.map((slot) => ({
          ...slot,
          options: slot.options
            .filter((o) => o.dish && o.dish.isActive && o.dish.deletedAt === null)
            .map((o) => ({
              ...o,
              dish: { ...o.dish, isAvailable: !short.dishes.has(o.dish.id) },
            })),
        })),
      }))
      .filter((c) =>
        c.slots.every((slot) => !slot.isRequired || slot.options.length > 0),
      )
      .map((c) => ({
        ...this.toComboResponse(c),
        // A combo is only as orderable as the slots a guest has to fill: one
        // required slot with nothing left in it and there is no combo.
        isAvailable: c.slots.every(
          (slot) =>
            !slot.isRequired || slot.options.some((o) => !short.dishes.has(o.dish.id)),
        ),
      }));

    const dishesByCategory = new Map<string, typeof dishesWithExtras>();
    const uncategorized: typeof dishesWithExtras = [];
    for (const dish of dishesWithExtras) {
      if (dish.categoryIds.length === 0) {
        uncategorized.push(dish);
        continue;
      }
      for (const categoryId of dish.categoryIds) {
        if (!dishesByCategory.has(categoryId)) dishesByCategory.set(categoryId, []);
        dishesByCategory.get(categoryId)!.push(dish);
      }
    }

    const combosByCategory = new Map<string, typeof combosWithCategoryIds>();
    for (const combo of combosWithCategoryIds) {
      for (const categoryId of combo.categoryIds) {
        if (!combosByCategory.has(categoryId)) combosByCategory.set(categoryId, []);
        combosByCategory.get(categoryId)!.push(combo);
      }
    }

    const categoriesWithContent = categoriesWithImage.map((category) => ({
      ...category,
      dishes: dishesByCategory.get(category.id) ?? [],
      combos: combosByCategory.get(category.id) ?? [],
      // What is on offer across the whole section, for the chip on the tab
      // and the line under its heading.
      promotions: categoryPromotions(category.id, activePromos),
    }));

    if (uncategorized.length > 0) {
      categoriesWithContent.push({
        // Not a row in the table, but every client has to be able to address
        // it — select it, key a scroll position on it, remember it was open.
        // A null id is not a category, and it took the whole catalog down
        // with it: one hard cast on the client and 282 dishes were gone.
        id: UNCATEGORIZED_CATEGORY_ID,
        branchId: ctx.branchId,
        parentCategoryId: null,
        imageId: null,
        imageUrl: null,
        nameEn: 'Uncategorized',
        nameRu: 'Без категории',
        nameTm: 'Kategoriýasyz',
        sortOrder: Number.MAX_SAFE_INTEGER,
        isActive: true,
        dishes: uncategorized,
        combos: [],
        promotions: [],
      } as unknown as (typeof categoriesWithContent)[number]);
    }

    // Resolve target names so buy_x_get_y cards can say what to buy and get.
    const dishNameById = new Map<string, NamedRef>(
      dishes.map((d) => [d.id, { nameEn: d.nameEn, nameRu: d.nameRu, nameTm: d.nameTm }]),
    );
    const categoryNameById = new Map<string, NamedRef>(
      categories.map((c) => [c.id, { nameEn: c.nameEn, nameRu: c.nameRu, nameTm: c.nameTm }]),
    );
    const comboNameById = new Map<string, NamedRef>(
      combos.map((c) => [c.id, { nameEn: c.nameEn, nameRu: c.nameRu, nameTm: c.nameTm }]),
    );
    const resolveTargetName = (t: DisplayPromo['targets'][number]): NamedRef | null => {
      if (t.dishId) return dishNameById.get(t.dishId) ?? null;
      if (t.categoryId) return categoryNameById.get(t.categoryId) ?? null;
      if (t.comboId) return comboNameById.get(t.comboId) ?? null;
      return null;
    };

    return {
      // One build serves every cafe: the colour is data, not a flag passed to
      // the compiler, so changing it is a setting rather than a new APK on
      // every tablet in the room.
      appearance: {
        accent: branch?.themeColor ?? null,
        // Второй цвет: тёмный тон страницы. Едет вместе с акцентом, потому
        // что порознь они и расходятся — планшету нужны оба сразу.
        second: branch?.secondColor ?? null,
        // Null until the cafe has opened «Внешний вид» at all, and null on a
        // box that has not synced the table yet: the tablet then shows the
        // look it has always shown rather than nothing.
        page: page?.settings ?? null,
      },
      categories: categoriesWithContent,
      combos: combosWithCategoryIds,
      // Only buy_x_get_y here — percent/fixed item promos already show as
      // badges on the dish cards. Each carries resolved buy/get lines so the
      // client can render "buy 2 X → get 1 Y free".
      promotions: bxgyDisplays(activePromos, resolveTargetName),
    };
  }

  // ---------------------------------------------------------------------
  // Shared helpers
  // ---------------------------------------------------------------------

  /// Which of these dishes have a tech card.
  ///
  /// `stock_recipe_lines` has no foreign key to `dishes` — the card is
  /// routinely written before the dish it describes, which is how a dish and
  /// its card land in one transaction — so there is no relation to include
  /// and the ids have to be asked for on their own.
  private async dishesWithACard(branchId: string, dishIds: string[]): Promise<Set<string>> {
    if (dishIds.length === 0) return new Set();
    const lines = await this.prisma.stockRecipeLine.findMany({
      where: { branchId, ownerKind: 'DISH', ownerId: { in: dishIds } },
      select: { ownerId: true },
      distinct: ['ownerId'],
    });
    return new Set(lines.map((l) => l.ownerId));
  }

  /// One dish, with the question asked for that dish alone.
  private async oneDishResponse(
    branchId: string,
    dish: Parameters<MenuService['toDishResponse']>[0] & { id: string },
  ) {
    const carded = await this.dishesWithACard(branchId, [dish.id]);
    const extras = await this.extraStationsByDish(branchId, [dish.id]);
    return this.toDishResponse(dish, carded.has(dish.id), extras.get(dish.id));
  }

  private toDishResponse(
    dish: {
      dishesExtras: { extraId: string }[];
      dishCategories: { categoryId: string }[];
      /// Named rather than left to the index signature: the links stand on
      /// their own only when there are any, and `dishCategoryIds` needs this
      /// as a string, not as `unknown`.
      categoryId: string | null;
      image: { id: string; folderName: string; ext: string } | null;
      variants?: VariantRow[];
    } & Record<string, unknown>,
    /// Whether anything says what one portion takes off the shelf.
    ///
    /// A dish may not be created without a card, so on a cafe that started
    /// after that rule this is always true. False means one of two things,
    /// and the cafe has to fix both the same way: a dish from before the
    /// rule, or one an old till wrote straight through replication, where
    /// the rule deliberately stays silent rather than dropping somebody's
    /// menu. Until a card is written the dish sells and deducts nothing.
    hasTechCard: boolean,
    /// Where else it prints, besides `kitchenStationId` (card #176). A
    /// client that finds this key knows the box takes `extraStationIds`.
    extraStationIds: string[] = [],
  ) {
    const { dishesExtras, dishCategories, variants, ...rest } = dish;
    return {
      ...this.withImageUrl(rest),
      categoryIds: dishCategoryIds({ ...rest, dishCategories }),
      extraIds: dishesExtras.map((de) => de.extraId),
      extraStationIds,
      variants: toVariantResponses(variants ?? []),
      hasTechCard,
    };
  }

  private toComboOptionDish(
    dish: {
      dishesExtras?: { extra: { id: string; isActive: boolean } & Record<string, unknown> }[];
      image: { id: string; folderName: string; ext: string } | null;
    } & Record<string, unknown>,
  ) {
    const { dishesExtras, ...rest } = dish;
    const withUrl = this.withImageUrl(rest as typeof dish);
    const extras = (dishesExtras ?? [])
      .filter((de) => de.extra.isActive)
      .map((de) => de.extra);
    return { ...withUrl, extras };
  }

  private toComboResponse(
    combo: {
      comboCategories: { categoryId: string }[];
      image: { id: string; folderName: string; ext: string } | null;
      slots?: {
        options: {
          dish: {
            dishesExtras?: { extra: { id: string; isActive: boolean } & Record<string, unknown> }[];
            image: { id: string; folderName: string; ext: string } | null;
          } & Record<string, unknown>;
        }[];
      }[] &
        Record<string, unknown>[];
    } & Record<string, unknown>,
  ) {
    const { comboCategories, slots, ...rest } = combo;
    return {
      ...this.withImageUrl(rest),
      categoryIds: comboCategories.map((cc) => cc.categoryId),
      slots: slots?.map((slot: any) => ({
        ...slot,
        options: slot.options.map((option: any) => ({
          ...option,
          dish: this.toComboOptionDish(option.dish),
        })),
      })),
    };
  }

  /// Resolves a fetched `image` relation (or null) into a ready-to-use
  /// `imageUrl` — see main.ts for the static file serving this points at.
  ///
  /// Кадра у блюда два: квадратный для гостевого сайта и широкий для
  /// планшета. Отдаются оба адреса, а выбирает тот, кто рисует: он один
  /// знает свою рамку. Пока второго кадра нет, его поле пустое, и клиент
  /// берёт тот, который есть.
  private withImageUrl<
    T extends {
      image: { id: string; folderName: string; ext: string } | null;
      imageWide?: { id: string; folderName: string; ext: string } | null;
    } & Record<string, unknown>,
  >(entity: T) {
    const { image, imageWide, ...rest } = entity;
    return { ...rest, imageUrl: imageUrl(image), imageWideUrl: imageUrl(imageWide ?? null) };
  }

  private async findOwned(
    model: 'category' | 'dish' | 'extra' | 'combo',
    id: string,
    branchId: string,
  ) {
    const record = await (this.prisma[model] as any).findUnique({ where: { id } });
    // Categories, dishes and combos are deleted by a timestamp; a deleted one
    // is not there to edit or to put back on sale.
    if (!record || record.branchId !== branchId || record.deletedAt) {
      throw new NotFoundException(`${model} not found`);
    }
    return record;
  }

  private async requireSameBranch(
    model: 'category' | 'kitchenStation' | 'dish',
    id: string,
    branchId: string,
  ) {
    const record = await (this.prisma[model] as any).findUnique({ where: { id } });
    if (!record || record.branchId !== branchId || (model === 'category' && record.deletedAt)) {
      httpFail(400, `${model} ${id} does not belong to this branch`);
    }
  }

  private async requireAllSameBranch(
    model: 'extra' | 'dish' | 'category' | 'kitchenStation',
    ids: string[],
    branchId: string,
  ) {
    const uniqueIds = [...new Set(ids)];
    const count = await (this.prisma[model] as any).count({
      where: {
        id: { in: uniqueIds },
        branchId,
        ...(model === 'category' ? { deletedAt: null } : {}),
      },
    });
    if (count !== uniqueIds.length) {
      httpFail(400, `One or more ${model} ids do not belong to this branch`);
    }
  }
}

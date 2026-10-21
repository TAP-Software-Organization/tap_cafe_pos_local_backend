import { Injectable, NotFoundException } from '@nestjs/common';
import { $Enums, Prisma } from '@prisma/client';

import { PrismaService } from '../../common/prisma/prisma.service';
import { httpFail } from '../../common/utils/http-fail';
import type { RequestContext } from '../../common/types/request-context';
import { CreateProductionDto } from './dto/create-production.dto';
import { ReceiveGoodsDto } from './dto/receive-goods.dto';
import { StockLedgerService } from './stock-ledger.service';

/// What the production screen asks for and what it posts back.
@Injectable()
export class StockService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly ledger: StockLedgerService,
  ) {}

  /**
   * The semi-finished goods this branch makes: a product with a recipe of its
   * own. The screen shows what one batch takes off the shelf, so the cook can
   * see it before pressing the button.
   */
  async producibles(branchId: string) {
    const lines = await this.prisma.stockRecipeLine.findMany({
      where: { branchId, ownerKind: 'PRODUCT' },
      select: { ownerId: true, productId: true, grossQty: true },
    });
    if (!lines.length) return [];

    const ids = [...new Set(lines.map((l) => l.ownerId))];
    const products = await this.prisma.stockProduct.findMany({
      where: { branchId, isActive: true, id: { in: [...ids, ...lines.map((l) => l.productId)] } },
      select: { id: true, nameEn: true, nameRu: true, nameTm: true, baseUnit: true, plannedYield: true },
    });
    const byId = new Map(products.map((p) => [p.id, p]));

    // Typed from the first push, not inferred as never[].
    const out: {
      id: string;
      nameEn: string;
      nameRu: string | null;
      nameTm: string | null;
      baseUnit: $Enums.StockUnit;
      plannedYield: Prisma.Decimal | null;
      onHand: Prisma.Decimal;
      recipe: {
        productId: string;
        name: string;
        nameRu: string | null;
        nameTm: string | null;
        unit: $Enums.StockUnit | null;
        grossQty: Prisma.Decimal;
      }[];
    }[] = [];
    for (const id of ids) {
      const product = byId.get(id);
      if (!product) continue;
      out.push({
        ...product,
        onHand: await this.ledger.balance(id),
        recipe: lines
          .filter((l) => l.ownerId === id)
          .map((l) => ({
            productId: l.productId,
            name: byId.get(l.productId)?.nameEn ?? '',
            nameRu: byId.get(l.productId)?.nameRu ?? null,
            nameTm: byId.get(l.productId)?.nameTm ?? null,
            unit: byId.get(l.productId)?.baseUnit ?? null,
            grossQty: l.grossQty,
          })),
      });
    }
    return out;
  }

  /**
   * What the cashier can put on an invoice: the products, their purchase
   * units, and who sells them.
   */
  async receivingOptions(branchId: string) {
    const [products, suppliers, places] = await Promise.all([
      this.prisma.stockProduct.findMany({
        where: { branchId, isActive: true },
        orderBy: { nameEn: 'asc' },
        select: {
          id: true,
          nameEn: true,
          nameRu: true,
          nameTm: true,
          baseUnit: true,
          units: {
            orderBy: { code: 'asc' },
            select: { id: true, code: true, factorToBase: true, isPurchaseDefault: true },
          },
        },
      }),
      this.prisma.supplier.findMany({
        where: { branchId, isActive: true },
        orderBy: { name: 'asc' },
        select: { id: true, name: true },
      }),
      this.prisma.storagePlace.findMany({
        where: { branchId, isActive: true },
        orderBy: [{ isDefault: 'desc' }, { nameEn: 'asc' }],
        select: { id: true, nameEn: true, nameRu: true, nameTm: true, isDefault: true },
      }),
    ]);
    return { products, suppliers, places };
  }

  /**
   * Goods came in. The invoice is written and the stock moves, together.
   *
   * Both quantities are kept: what the cashier typed, in the unit the cafe
   * buys in, and what that came to in the unit it counts in. So is the factor
   * between them — a supplier who changes the pack size must not silently
   * reprice last month's invoice (SYNC-CONTRACT R10, and the same reason the
   * price is snapshotted on an order line).
   *
   * The movement carries the money as well as the quantity, which is what
   * makes average cost a question to the ledger rather than a number somebody
   * maintains.
   */
  async receive(ctx: RequestContext, dto: ReceiveGoodsDto) {
    const place = await this.placeFor(ctx.branchId, dto.storagePlaceId);
    const productIds = [...new Set(dto.lines.map((l) => l.productId))];
    const products = await this.prisma.stockProduct.findMany({
      where: { branchId: ctx.branchId, id: { in: productIds } },
      select: { id: true, units: { select: { id: true, factorToBase: true } } },
    });
    if (products.length !== productIds.length) {
      throw new NotFoundException('A line points at a product this branch does not have');
    }
    const byId = new Map(products.map((p) => [p.id, p]));

    const receivedAt = dto.receivedAt ? new Date(dto.receivedAt) : new Date();
    const prepared = dto.lines.map((line) => {
      const product = byId.get(line.productId)!;
      const unit = line.unitId ? product.units.find((u) => u.id === line.unitId) : undefined;
      if (line.unitId && !unit) {
        httpFail(400, 'That purchase unit does not belong to this product');
      }
      // No unit named: the cafe buys it in the same unit it counts it in.
      const factor = unit ? unit.factorToBase : new Prisma.Decimal(1);
      const entered = new Prisma.Decimal(line.quantity);
      const unitPrice = new Prisma.Decimal(line.unitPrice);
      return {
        productId: line.productId,
        enteredQty: entered,
        enteredUnit: line.unitId ?? null,
        factorUsed: factor,
        baseQty: entered.mul(factor),
        unitPrice,
        lineTotal: entered.mul(unitPrice).toDecimalPlaces(2),
      };
    });
    const total = prepared.reduce((sum, l) => sum.add(l.lineTotal), new Prisma.Decimal(0));

    return this.prisma.$transaction(async (tx) => {
      const invoice = await tx.supplyInvoice.create({
        data: {
          branchId: ctx.branchId,
          supplierId: dto.supplierId ?? null,
          storagePlaceId: place,
          number: dto.number?.trim() || null,
          receivedAt,
          total,
          note: dto.note?.trim() || null,
          createdBy: ctx.userId,
        },
      });
      for (const line of prepared) {
        const row = await tx.supplyInvoiceLine.create({
          data: {
            branchId: ctx.branchId,
            invoiceId: invoice.id,
            productId: line.productId,
            enteredQty: line.enteredQty,
            enteredUnit: line.enteredUnit,
            factorUsed: line.factorUsed,
            baseQty: line.baseQty,
            unitPrice: line.unitPrice,
            lineTotal: line.lineTotal,
          },
        });
        await this.ledger.record(tx, ctx.branchId, [
          {
            productId: line.productId,
            storagePlaceId: place,
            qtyDelta: line.baseQty,
            valueDelta: line.lineTotal,
            reason: 'PURCHASE',
            sourceKind: 'PURCHASE_LINE',
            sourceId: row.id,
            sourceSeq: 0,
            occurredAt: receivedAt,
            createdBy: ctx.userId,
          },
        ]);
      }
      return { id: invoice.id, total, lines: prepared.length };
    });
  }

  /** Record a batch. Everything lands together or not at all. */
  async produce(ctx: RequestContext, dto: CreateProductionDto) {
    const product = await this.prisma.stockProduct.findFirst({
      where: { id: dto.productId, branchId: ctx.branchId },
      select: { id: true, plannedYield: true },
    });
    if (!product) throw new NotFoundException('Product not found');

    const placeId = await this.placeFor(ctx.branchId, dto.storagePlaceId);

    const batches = dto.batches ?? 1;
    const outputQty = new Prisma.Decimal(dto.outputQty);
    if (outputQty.lte(0)) {
      // A batch that yielded nothing is a write-off of the ingredients, with
      // a reason — not a production of zero (card #114).
      httpFail(400, 'A batch has to yield something — write the ingredients off instead');
    }

    return this.prisma.$transaction((tx) =>
      this.ledger.produce(tx, {
        branchId: ctx.branchId,
        productId: product.id,
        storagePlaceId: placeId,
        batches,
        outputQty,
        createdBy: ctx.userId,
        note: dto.note ?? null,
      }),
    );
  }

  /**
   * Where this lands. A branch always has at least one place, created with
   * the branch; asking the cashier to choose while there is only one is noise.
   */
  private async placeFor(branchId: string, wanted?: string): Promise<string> {
    const place = wanted
      ? await this.prisma.storagePlace.findFirst({
          where: { id: wanted, branchId, isActive: true },
          select: { id: true },
        })
      : await this.prisma.storagePlace.findFirst({
          where: { branchId, isActive: true },
          orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }],
          select: { id: true },
        });
    if (!place) {
      httpFail(400, 'This branch has no storage place to put it in');
    }
    return place!.id;
  }
}

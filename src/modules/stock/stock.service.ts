import { Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { $Enums, Prisma } from '@prisma/client';

import { PrismaService } from '../../common/prisma/prisma.service';
import { httpFail } from '../../common/utils/http-fail';
import type { RequestContext } from '../../common/types/request-context';
import { CreateProductionDto } from './dto/create-production.dto';
import { ReceiveGoodsDto } from './dto/receive-goods.dto';
import { InvoiceQueryDto } from './dto/stock-history.dto';
import { MovementQueryDto } from './dto/stock-movements.dto';
import { TransferDto, WriteOffDto } from './dto/stock-ops.dto';
import { StockAccessService } from './stock-access.service';
import { StockLedgerService } from './stock-ledger.service';
import { pricedArrivals } from './priced-arrivals';

/// What the production screen asks for and what it posts back.
@Injectable()
export class StockService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly ledger: StockLedgerService,
    // Which places this person may work at all (card #135). Everything that
    // reads a quantity or writes a movement goes through it.
    private readonly access: StockAccessService,
  ) {}

  /**
   * The semi-finished goods this branch makes: a product with a recipe of its
   * own. The screen shows what one batch takes off the shelf, so the cook can
   * see it before pressing the button.
   */
  async producibles(ctx: RequestContext) {
    const branchId = ctx.branchId;
    const place = await this.access.placeFilter(ctx.userId, branchId);
    const lines = await this.prisma.stockRecipeLine.findMany({
      where: { branchId, ownerKind: 'PRODUCT' },
      select: { ownerId: true, productId: true, grossQty: true },
    });
    if (!lines.length) return [];

    const ids = [...new Set(lines.map((l) => l.ownerId))];
    void place;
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
  async receivingOptions(ctx: RequestContext) {
    const branchId = ctx.branchId;
    const allowed = await this.access.placesFor(ctx.userId, branchId);
    const [products, suppliers, places, sums, lastBuys] = await Promise.all([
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
        // Only the places this person may work: the picker must not offer a
        // place the server is going to refuse.
        where: { branchId, isActive: true, ...(allowed ? { id: { in: allowed } } : {}) },
        orderBy: [{ isDefault: 'desc' }, { nameEn: 'asc' }],
        select: { id: true, nameEn: true, nameRu: true, nameTm: true, isDefault: true },
      }),
      // What the cafe holds of each, every shelf together — the number the
      // cashier checks a delivery against.
      this.prisma.stockMovement.groupBy({
        by: ['productId'],
        where: { branchId },
        _sum: { qtyDelta: true },
      }),
      // The last priced delivery of each, so the sheet can say «last time
      // 30 m. / кг» beside the price box (Rasul, 5 Dec 2026). A free arrival
      // is not a price and is skipped.
      this.prisma.$queryRaw<{ productId: string; qty: Prisma.Decimal; value: Prisma.Decimal; at: Date }[]>`
        SELECT DISTINCT ON (m.product_id)
               m.product_id AS "productId", m.qty_delta AS qty, m.value_delta AS value, m.occurred_at AS at
          FROM stock_movements m
          JOIN stock_products p ON p.id = m.product_id
         WHERE m.branch_id = ${branchId}::uuid
           AND m.reason = 'PURCHASE' AND m.qty_delta > 0 AND m.value_delta > 0
           AND (p.cost_from IS NULL OR m.occurred_at > p.cost_from)
           -- A cancelled arrival is not the last price (source_seq 1 takes it back).
           AND NOT EXISTS (
             SELECT 1 FROM stock_movements x
              WHERE x.source_kind = 'PURCHASE_LINE' AND x.source_id = m.source_id AND x.source_seq = 1
           )
         ORDER BY m.product_id, m.occurred_at DESC, m.created_at DESC`,
    ]);
    const onHand = new Map(sums.map((s) => [s.productId, s._sum.qtyDelta ?? new Prisma.Decimal(0)]));
    const last = new Map(
      (lastBuys ?? []).map((b) => [
        b.productId,
        {
          // Money per one base unit: per gram, per ml, per piece.
          perBase: new Prisma.Decimal(b.value).div(new Prisma.Decimal(b.qty)).toDecimalPlaces(6).toString(),
          at: b.at instanceof Date ? b.at.toISOString() : String(b.at),
        },
      ]),
    );
    return {
      // Both fields are new in 1.1.7; an older till ignores them.
      products: products.map((p) => ({
        ...p,
        onHand: (onHand.get(p.id) ?? new Prisma.Decimal(0)).toString(),
        lastPrice: last.get(p.id) ?? null,
      })),
      suppliers,
      places,
    };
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
  /**
   * Приходы этого филиала, свежие сверху — последние пятьдесят.
   *
   * Накладная — бумага поставщика, превращённая в остаток и в цену: из неё
   * считается себестоимость каждого блюда. Поэтому её надо уметь открыть и
   * перечитать — чья машина привезла, по какой цене, кто принял (Расул,
   * 16 дек 2026). Узкий кладовщик видит приходы только своих мест.
   */
  async invoices(ctx: RequestContext, q: InvoiceQueryDto = {}) {
    const allowed = await this.access.placesFor(ctx.userId, ctx.branchId);
    const from = q.from ? new Date(q.from) : null;
    const to = q.to ? new Date(q.to) : null;
    // Склад из фильтра не расширяет права: человек, которому отдан бар,
    // спросив склад кухни, не увидит её накладных.
    const place =
      q.storagePlaceId && (!allowed || allowed.includes(q.storagePlaceId))
        ? { storagePlaceId: q.storagePlaceId }
        : q.storagePlaceId
          ? // Склад, которого человеку не отдали: пустой список вместо отказа —
            // фильтр чужого склада показывает пусто, а не сообщение об ошибке.
            { storagePlaceId: { in: [] as string[] } }
          : allowed
            ? { storagePlaceId: { in: allowed } }
            : {};
    const rows = await this.prisma.supplyInvoice.findMany({
      where: {
        branchId: ctx.branchId,
        ...place,
        ...(q.supplierId ? { supplierId: q.supplierId } : {}),
        ...(from || to
          ? { receivedAt: { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) } }
          : {}),
      },
      orderBy: { receivedAt: 'desc' },
      take: q.take ?? 50,
      skip: q.skip ?? 0,
      include: {
        supplier: { select: { id: true, name: true } },
        storagePlace: { select: { nameEn: true, nameRu: true, nameTm: true } },
        createdByUser: { select: { id: true, username: true, phone: true } },
        _count: { select: { lines: true } },
      },
    });
    const cancelled = await this.cancelledInvoices(rows.map((r) => r.id));
    return rows.map(({ _count, ...invoice }) => ({
      ...invoice,
      lines: _count.lines,
      cancelled: cancelled.get(invoice.id) ?? null,
    }));
  }

  /**
   * Какие из этих накладных отменили в кабинете, кто, когда и почему
   * (16 дек 2026). Накладную не удаляют: облако дописывает к каждой её строке
   * обратное движение — та же строка, следующая ревизия, — и оно приезжает
   * сюда обычной синхронизацией.
   */
  private async cancelledInvoices(ids: string[]) {
    if (!ids.length) return new Map<string, { at: Date; note: string | null; by: string | null }>();
    const rows = await this.prisma.$queryRaw<
      { invoiceId: string; at: Date; note: string | null; by: string | null }[]
    >`
      SELECT DISTINCT ON (l.invoice_id) l.invoice_id::text AS "invoiceId", m.created_at AS at, m.note,
             COALESCE(u.username, u.phone) AS by
        FROM supply_invoice_lines l
        JOIN stock_movements m ON m.source_kind = 'PURCHASE_LINE' AND m.source_id = l.id AND m.source_seq = 1
        LEFT JOIN users u ON u.id = m.created_by
       WHERE l.invoice_id = ANY(${ids}::uuid[])
       ORDER BY l.invoice_id, m.created_at`;
    return new Map(rows.map(({ invoiceId, ...c }) => [invoiceId, c]));
  }

  /** Одна накладная со строками: что привезли, сколько и почём. */
  async invoice(ctx: RequestContext, id: string) {
    const invoice = await this.prisma.supplyInvoice.findFirst({
      where: { id, branchId: ctx.branchId },
      include: {
        supplier: { select: { id: true, name: true } },
        storagePlace: { select: { nameEn: true, nameRu: true, nameTm: true } },
        createdByUser: { select: { id: true, username: true, phone: true } },
        lines: {
          include: {
            product: {
              select: { id: true, nameEn: true, nameRu: true, nameTm: true, baseUnit: true },
            },
          },
        },
      },
    });
    if (!invoice) throw new NotFoundException('Invoice not found');
    await this.access.assertMay(ctx.userId, ctx.branchId, invoice.storagePlaceId);
    return { ...invoice, cancelled: (await this.cancelledInvoices([id])).get(id) ?? null };
  }

  async receive(ctx: RequestContext, dto: ReceiveGoodsDto) {
    await this.access.assertMay(ctx.userId, ctx.branchId, dto.storagePlaceId);
    const place = await this.placeFor(ctx.branchId, dto.storagePlaceId, await this.access.placesFor(ctx.userId, ctx.branchId));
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
    await this.access.assertMay(ctx.userId, ctx.branchId, dto.storagePlaceId);
    const product = await this.prisma.stockProduct.findFirst({
      where: { id: dto.productId, branchId: ctx.branchId },
      select: { id: true, plannedYield: true },
    });
    if (!product) throw new NotFoundException('Product not found');

    const placeId = await this.placeFor(ctx.branchId, dto.storagePlaceId, await this.access.placesFor(ctx.userId, ctx.branchId));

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
   * What the branch holds: every product, what its movements add up to, and
   * what a unit of it has cost.
   *
   * The balance is a sum over the ledger every time it is asked for. Nobody
   * keeps a number up to date, so nobody can be wrong about it.
   */
  async balances(ctx: RequestContext) {
    const branchId = ctx.branchId;
    // What is on the shelves this person may look at. A cook who runs the bar
    // is not shown the store room's rice, and the arithmetic behind the number
    // is the same sum over the same ledger, narrowed by place.
    const place = await this.access.placeFilter(ctx.userId, branchId);
    const priced = await pricedArrivals(this.prisma, { branchId });
    const [products, sums, costs] = await Promise.all([
      this.prisma.stockProduct.findMany({
        where: { branchId, isActive: true },
        orderBy: { nameEn: 'asc' },
        select: {
          id: true,
          nameEn: true,
          nameRu: true,
          nameTm: true,
          baseUnit: true,
          minQty: true,
        },
      }),
      this.prisma.stockMovement.groupBy({
        by: ['productId'],
        where: { branchId, ...place },
        _sum: { qtyDelta: true },
      }),
      this.prisma.stockMovement.groupBy({
        by: ['productId'],
        where: { branchId, ...priced, ...place },
        _sum: { qtyDelta: true, valueDelta: true },
      }),
    ]);
    const onHand = new Map(sums.map((r) => [r.productId, r._sum.qtyDelta ?? new Prisma.Decimal(0)]));
    const avg = new Map(
      costs
        .filter((r) => !(r._sum.qtyDelta ?? new Prisma.Decimal(0)).isZero())
        .map((r) => [r.productId, (r._sum.valueDelta ?? new Prisma.Decimal(0)).div(r._sum.qtyDelta!)]),
    );
    return products.map((p) => {
      const qty = onHand.get(p.id) ?? new Prisma.Decimal(0);
      const unitCost = avg.get(p.id) ?? new Prisma.Decimal(0);
      return {
        ...p,
        onHand: qty,
        avgCost: unitCost,
        value: qty.mul(unitCost).toDecimalPlaces(2),
        // Below the minimum the cafe set for it. Null minimum means nobody
        // asked to be warned.
        low: p.minQty != null && qty.lt(p.minQty),
      };
    });
  }

  /**
   * One ingredient's life, or the whole store's: every movement, newest first.
   *
   * This is what a person reaches for when a balance looks wrong. The balance
   * is a sum over these rows, so the two can never disagree — and each row
   * carries what caused it, so «where did four kilos go» has an answer and not
   * a shrug.
   *
   * Dated by `occurredAt`, when it happened, not by when the row was written:
   * a delivery entered in the evening belongs to the morning it arrived.
   */
  async movements(ctx: RequestContext, q: MovementQueryDto) {
    const branchId = ctx.branchId;
    // The same narrowing the balances get (card #135): a person who holds the
    // bar reads the bar's history and not the store room's.
    const place = await this.access.placeFilter(ctx.userId, branchId);
    const from = q.from ? new Date(q.from) : null;
    const to = q.to ? new Date(q.to) : null;
    const where: Prisma.StockMovementWhereInput = {
      branchId,
      ...place,
      ...(q.productId ? { productId: q.productId } : {}),
      ...(q.storagePlaceId ? { storagePlaceId: q.storagePlaceId } : {}),
      ...(q.reason ? { reason: q.reason } : {}),
      // Причина списания сужает только списания: у прихода её нет вовсе, и
      // спрашивать «порченое среди приходов» смысла не имеет.
      ...(q.wasteReason ? { reason: 'WASTE' as const, wasteReason: q.wasteReason } : {}),
      ...(from || to
        ? { occurredAt: { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) } }
        : {}),
    };

    const take = q.take ?? 100;
    const [rows, total, totals] = await Promise.all([
      this.prisma.stockMovement.findMany({
        where,
        // Two movements of one act share a moment; the write order breaks the
        // tie, so a transfer never reads as arriving before it left.
        orderBy: [{ occurredAt: 'desc' }, { createdAt: 'desc' }],
        take,
        skip: q.skip ?? 0,
        select: {
          id: true,
          occurredAt: true,
          qtyDelta: true,
          valueDelta: true,
          reason: true,
          wasteReason: true,
          note: true,
          sourceKind: true,
          sourceId: true,
          product: { select: { id: true, nameEn: true, nameRu: true, nameTm: true, baseUnit: true } },
          storagePlace: { select: { id: true, nameEn: true, nameRu: true, nameTm: true } },
          createdByUser: { select: { id: true, username: true, phone: true } },
        },
      }),
      this.prisma.stockMovement.count({ where }),
      this.periodTotals(q.productId ? where : null),
    ]);

    // Экран списаний спрашивает про всё кафе сразу, и килограммы фарша с
    // литрами масла в одну цифру не складываются — а манаты складываются.
    // Поэтому у списаний всегда есть сумма, даже когда позиций много
    // (Расул, 18 дек 2026).
    const asked = q.reason === 'WASTE' || q.wasteReason;
    const money = asked
      ? await this.prisma.stockMovement.aggregate({ where, _sum: { valueDelta: true } })
      : null;
    const wasteValue = money
      ? (money._sum.valueDelta ?? new Prisma.Decimal(0)).abs()
      : null;

    return { total, rows, totals, wasteValue };
  }

  /**
   * In, out and thrown away over the whole filtered period — not over the page.
   *
   * Only for one ingredient. Kilos of mince and litres of oil add up to a
   * number in no unit at all, so a mixed list gets no totals rather than a
   * meaningless one.
   */
  private async periodTotals(where: Prisma.StockMovementWhereInput | null) {
    if (!where) return null;
    const [inward, outward, wasted] = await Promise.all([
      this.prisma.stockMovement.aggregate({
        // A cancelled arrival comes off what came in and a cancelled write-off
        // off what went out, so the period reads as if neither had been typed.
        where: { AND: [where, { OR: [{ reason: 'PURCHASE' }, { reason: { not: 'WASTE' }, qtyDelta: { gt: 0 } }] }] },
        _sum: { qtyDelta: true, valueDelta: true },
      }),
      this.prisma.stockMovement.aggregate({
        where: { AND: [where, { OR: [{ reason: 'WASTE' }, { reason: { not: 'PURCHASE' }, qtyDelta: { lt: 0 } }] }] },
        _sum: { qtyDelta: true, valueDelta: true },
      }),
      this.prisma.stockMovement.aggregate({
        where: { ...where, reason: 'WASTE' },
        _sum: { qtyDelta: true, valueDelta: true },
      }),
    ]);
    const zero = new Prisma.Decimal(0);
    return {
      in: inward._sum.qtyDelta ?? zero,
      // Positive, because «ушло 4 кг» reads better than «ушло −4 кг».
      out: (outward._sum.qtyDelta ?? zero).negated(),
      waste: (wasted._sum.qtyDelta ?? zero).negated(),
      wasteValue: (wasted._sum.valueDelta ?? zero).negated().toDecimalPlaces(2),
    };
  }

  /**
   * Something is gone and nobody sold it.
   *
   * The reason is required, because a write-off without one is a number that
   * explains nothing: two kilos of mince left the fridge and the cafe cannot
   * tell theft from a power cut.
   */
  async writeOff(ctx: RequestContext, dto: WriteOffDto) {
    await this.access.assertMay(ctx.userId, ctx.branchId, dto.storagePlaceId);
    const place = await this.placeFor(ctx.branchId, dto.storagePlaceId, await this.access.placesFor(ctx.userId, ctx.branchId));
    await this.ownedProduct(ctx.branchId, dto.productId);
    const id = randomUUID();
    await this.prisma.$transaction((tx) =>
      this.ledger.record(tx, ctx.branchId, [
        {
          productId: dto.productId,
          storagePlaceId: place,
          qtyDelta: new Prisma.Decimal(dto.quantity).negated(),
          reason: 'WASTE',
          wasteReason: dto.reason,
          note: dto.note?.trim() || null,
          sourceKind: 'WASTE',
          sourceId: id,
          sourceSeq: 0,
          occurredAt: new Date(),
          createdBy: ctx.userId,
        },
      ]),
    );
    return { id };
  }

  /**
   * Stock moving from one place in the branch to another: out of the store
   * room, into the kitchen.
   *
   * One action, two rows, one transaction. Within a branch there is nothing to
   * confirm — the store room and the kitchen are the same building and the
   * same box. Between branches it would have to be two steps with the goods
   * in transit, because the sending box cannot write the receiving branch's
   * rows; that is not in 1.1.
   */
  async transfer(ctx: RequestContext, dto: TransferDto) {
    // Both ends, not just the one goods leave: carrying a sack into a place
    // somebody else answers for is as much a change to their shelf as taking
    // one out of it.
    await this.access.assertMay(ctx.userId, ctx.branchId, dto.fromPlaceId, dto.toPlaceId);
    if (dto.fromPlaceId === dto.toPlaceId) {
      httpFail(400, 'Moving it to where it already is changes nothing');
    }
    await this.ownedProduct(ctx.branchId, dto.productId);
    const from = await this.placeFor(ctx.branchId, dto.fromPlaceId);
    const to = await this.placeFor(ctx.branchId, dto.toPlaceId);
    const id = randomUUID();
    const qty = new Prisma.Decimal(dto.quantity);
    const at = new Date();
    await this.prisma.$transaction(async (tx) => {
      // Carrying a sack across the yard neither spends money nor earns it, so
      // both halves move the same value as well as the same quantity. Leave
      // the value off and the arrival reads as a free one: average cost is
      // value-in over quantity-in, and a zero-cost arrival drags it down —
      // the stock would quietly get cheaper every time somebody moved it.
      const value = qty.mul(await this.ledger.averageCost(tx, dto.productId)).toDecimalPlaces(2);
      await this.ledger.record(tx, ctx.branchId, [
        {
          productId: dto.productId,
          storagePlaceId: from,
          qtyDelta: qty.negated(),
          valueDelta: value.negated(),
          reason: 'TRANSFER_OUT',
          note: dto.note?.trim() || null,
          sourceKind: 'TRANSFER',
          sourceId: id,
          sourceSeq: 0,
          occurredAt: at,
          createdBy: ctx.userId,
        },
        {
          productId: dto.productId,
          storagePlaceId: to,
          qtyDelta: qty,
          valueDelta: value,
          reason: 'TRANSFER_IN',
          note: dto.note?.trim() || null,
          sourceKind: 'TRANSFER',
          sourceId: id,
          // The other half of the same event: same source, next revision, so
          // the pair keeps one identity and neither can be written twice.
          sourceSeq: 1,
          occurredAt: at,
          createdBy: ctx.userId,
        },
      ]);
    });
    return { id };
  }

  /** The product belongs to this branch, or there is nothing to do. */
  private async ownedProduct(branchId: string, productId: string) {
    const found = await this.prisma.stockProduct.findFirst({
      where: { id: productId, branchId },
      select: { id: true },
    });
    if (!found) throw new NotFoundException('Product not found');
  }

  /**
   * Where this lands. A branch always has at least one place, created with
   * the branch; asking the cashier to choose while there is only one is noise.
   */
  private async placeFor(branchId: string, wanted?: string, allowed?: string[] | null): Promise<string> {
    // Nobody is defaulted into a place they may not work: a person who holds
    // the bar alone gets the bar, not the branch's default store room.
    const mine = allowed ? { id: { in: allowed } } : {};
    const place = wanted
      ? await this.prisma.storagePlace.findFirst({
          where: { id: wanted, branchId, isActive: true },
          select: { id: true },
        })
      : await this.prisma.storagePlace.findFirst({
          where: { branchId, isActive: true, ...mine },
          orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }],
          select: { id: true },
        });
    if (!place) {
      httpFail(400, 'This branch has no storage place to put it in');
    }
    return place!.id;
  }
}

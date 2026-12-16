import { Injectable } from '@nestjs/common';
import { $Enums, Prisma } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service';
import { pricedArrivals } from '../stock/priced-arrivals';

const ZERO = new Prisma.Decimal(0);

/**
 * What the stock did, for the people who have to answer for it (card #116).
 * A port of the cloud's stock-reports.service.ts — same queries, same JSON —
 * for the till's reports with the internet down.
 *
 * Everything here is read out of the ledger — the same rows the boxes sent
 * up, each written once. Nothing is cached on a product and nothing is
 * recomputed into a stored total, so two reports of the same period cannot
 * disagree, and a report run next year gives the number it gave today.
 */
@Injectable()
export class StockReportsService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * What is held, where.
   *
   * A branch total hides the thing a manager is looking for: forty kilos of
   * rice is fine, forty kilos of rice all sitting in the bar is not.
   */
  async balancesByPlace(branchId: string, allowed?: string[] | null) {
    // Narrowed to the places this person holds (card #135); null and undefined
    // both mean «all of them», which is what a branch with no assignments is.
    const mine = allowed ? { storagePlaceId: { in: allowed } } : {};
    const [rows, products, places, costs] = await Promise.all([
      this.prisma.stockMovement.groupBy({
        by: ['productId', 'storagePlaceId'],
        where: { branchId, ...mine },
        _sum: { qtyDelta: true },
      }),
      this.prisma.stockProduct.findMany({
        where: { branchId },
        select: { id: true, nameEn: true, nameRu: true, nameTm: true, baseUnit: true, minQty: true },
      }),
      this.prisma.storagePlace.findMany({
        where: { branchId, ...(allowed ? { id: { in: allowed } } : {}) },
        select: { id: true, nameEn: true, nameRu: true, nameTm: true },
      }),
      this.averageCosts(branchId),
    ]);

    const product = new Map(products.map((p) => [p.id, p]));
    const place = new Map(places.map((p) => [p.id, p]));

    return rows
      .filter((r) => product.has(r.productId))
      .map((r) => {
        const qty = r._sum.qtyDelta ?? ZERO;
        const cost = costs.get(r.productId) ?? ZERO;
        return {
          product: product.get(r.productId)!,
          place: place.get(r.storagePlaceId) ?? null,
          onHand: qty,
          value: qty.mul(cost).toDecimalPlaces(2),
        };
      })
      // Empty shelves last: a place that holds nothing of a product is a row
      // nobody is looking for, but it still answers "did it ever sit here".
      .sort((a, b) =>
        a.product.nameEn.localeCompare(b.product.nameEn) ||
        (b.onHand.comparedTo(a.onHand) as number),
      );
  }

  /**
   * Every movement in a period, newest first.
   *
   * This is the report a cafe reaches for when a number looks wrong, so it
   * carries what each row was caused by — the sale, the invoice, the count
   * — and who was signed in when it happened.
   */
  async movements(
    branchId: string,
    q: {
      from?: Date;
      to?: Date;
      productId?: string;
      storagePlaceId?: string;
      reason?: $Enums.StockMoveReason;
      take?: number;
      skip?: number;
    },
    allowed?: string[] | null,
  ) {
    const where: Prisma.StockMovementWhereInput = {
      branchId,
      // Card #135: a person who holds the bar reads the bar's history.
      ...(allowed ? { storagePlaceId: { in: allowed } } : {}),
      ...(q.productId ? { productId: q.productId } : {}),
      ...(q.storagePlaceId ? { storagePlaceId: q.storagePlaceId } : {}),
      ...(q.reason ? { reason: q.reason } : {}),
      ...(q.from || q.to
        ? { occurredAt: { ...(q.from ? { gte: q.from } : {}), ...(q.to ? { lte: q.to } : {}) } }
        : {}),
    };

    const take = Math.min(q.take ?? 100, 500);
    const [rows, total] = await Promise.all([
      this.prisma.stockMovement.findMany({
        where,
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
          sourceSeq: true,
          product: { select: { id: true, nameEn: true, nameRu: true, nameTm: true, baseUnit: true } },
          storagePlace: { select: { id: true, nameEn: true, nameRu: true, nameTm: true } },
          createdByUser: { select: { id: true, username: true, phone: true } },
        },
      }),
      this.prisma.stockMovement.count({ where }),
    ]);

    return {
      total,
      rows: rows.map(({ sourceSeq, ...r }) => ({
        ...r,
        // An arrival or a write-off taken back: the same reason with the
        // opposite sign, which needs a word of its own on the screen.
        cancels: (r.sourceKind === 'PURCHASE_LINE' || r.sourceKind === 'WASTE') && sourceSeq > 0,
      })),
    };
  }

  /**
   * What was thrown away in a period, by reason.
   *
   * The reason is the whole point of recording a write-off: a cafe that loses
   * the same product to the same cause every week has a fridge to fix, not a
   * number to accept.
   */
  async waste(branchId: string, from?: Date, to?: Date, allowed?: string[] | null) {
    const where: Prisma.StockMovementWhereInput = {
      branchId,
      reason: 'WASTE',
      ...(allowed ? { storagePlaceId: { in: allowed } } : {}),
      ...(from || to
        ? { occurredAt: { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) } }
        : {}),
    };

    const [byReason, byProduct, products, costs] = await Promise.all([
      // Grouped by reason *and* product, because the money is priced from
      // what the product has cost: summing `value_delta` here read zero for
      // every write-off the till ever made — it records the quantity and
      // leaves the value alone — while the by-product half of this same
      // report priced it properly. One report, two answers.
      this.prisma.stockMovement.groupBy({
        by: ['wasteReason', 'productId'],
        where,
        _sum: { qtyDelta: true },
      }),
      this.prisma.stockMovement.groupBy({
        by: ['productId', 'wasteReason'],
        where,
        _sum: { qtyDelta: true },
      }),
      this.prisma.stockProduct.findMany({
        where: { branchId },
        select: { id: true, nameEn: true, nameRu: true, nameTm: true, baseUnit: true },
      }),
      this.averageCosts(branchId),
    ]);

    const product = new Map(products.map((p) => [p.id, p]));

    return {
      byReason: [...byReason
        .reduce((acc, r) => {
          const qty = (r._sum.qtyDelta ?? ZERO).negated();
          // Null is a write-off from before reasons were required; it is
          // still a loss, and hiding it would make the total disagree with
          // the ledger.
          const key = r.wasteReason ?? '';
          const was = acc.get(key) ?? { reason: r.wasteReason, quantity: ZERO, value: ZERO };
          acc.set(key, {
            reason: r.wasteReason,
            quantity: was.quantity.add(qty),
            value: was.value.add(qty.mul(costs.get(r.productId) ?? ZERO)),
          });
          return acc;
        }, new Map<string, { reason: string | null; quantity: Prisma.Decimal; value: Prisma.Decimal }>())
        .values()]
        // A write-off that was taken back adds up to nothing.
        .filter((r) => !r.quantity.isZero())
        .map((r) => ({ ...r, value: r.value.toDecimalPlaces(2) })),
      byProduct: byProduct
        .filter((r) => product.has(r.productId) && !(r._sum.qtyDelta ?? ZERO).isZero())
        .map((r) => {
          const qty = (r._sum.qtyDelta ?? ZERO).negated();
          return {
            product: product.get(r.productId)!,
            reason: r.wasteReason,
            quantity: qty,
            // Written off at what the product has cost, so the line is money
            // and not just grams.
            value: qty.mul(costs.get(r.productId) ?? ZERO).toDecimalPlaces(2),
          };
        })
        .sort((a, b) => b.value.comparedTo(a.value) as number),
    };
  }

  /**
   * The turnover sheet («оборотная ведомость»): per product, what it held
   * when the period began, what came in and went out by kind, and what it held
   * at the end — each also in money at the product's average cost. Opening +
   * in − out = closing by construction: every figure is a sum of the same
   * ledger rows, split by when they happened.
   */
  async turnover(branchId: string, from?: Date, to?: Date, allowed?: string[] | null) {
    const end = to ?? new Date();
    const start = from ?? new Date(end.getTime() - 7 * 86_400_000);
    const mine = allowed ? Prisma.sql`AND m.storage_place_id = ANY(${allowed}::uuid[])` : Prisma.empty;
    const [rows, costs] = await Promise.all([
      this.prisma.$queryRaw<
        { productId: string; opening: Prisma.Decimal; purchase: Prisma.Decimal; production: Prisma.Decimal; transferIn: Prisma.Decimal; returns: Prisma.Decimal; sale: Prisma.Decimal; productionOut: Prisma.Decimal; waste: Prisma.Decimal; transferOut: Prisma.Decimal; adjust: Prisma.Decimal; closing: Prisma.Decimal }[]
      >`
        SELECT m.product_id::text AS "productId",
               COALESCE(SUM(m.qty_delta) FILTER (WHERE m.occurred_at < ${start}), 0) AS opening,
               COALESCE(SUM(m.qty_delta) FILTER (WHERE m.occurred_at >= ${start} AND m.reason = 'PURCHASE'), 0) AS purchase,
               COALESCE(SUM(m.qty_delta) FILTER (WHERE m.occurred_at >= ${start} AND m.reason = 'PRODUCTION_IN'), 0) AS production,
               COALESCE(SUM(m.qty_delta) FILTER (WHERE m.occurred_at >= ${start} AND m.reason = 'TRANSFER_IN'), 0) AS "transferIn",
               COALESCE(SUM(m.qty_delta) FILTER (WHERE m.occurred_at >= ${start} AND m.reason = 'SALE_RETURN'), 0) AS returns,
               COALESCE(-SUM(m.qty_delta) FILTER (WHERE m.occurred_at >= ${start} AND m.reason = 'SALE'), 0) AS sale,
               COALESCE(-SUM(m.qty_delta) FILTER (WHERE m.occurred_at >= ${start} AND m.reason = 'PRODUCTION_OUT'), 0) AS "productionOut",
               COALESCE(-SUM(m.qty_delta) FILTER (WHERE m.occurred_at >= ${start} AND m.reason = 'WASTE'), 0) AS waste,
               COALESCE(-SUM(m.qty_delta) FILTER (WHERE m.occurred_at >= ${start} AND m.reason = 'TRANSFER_OUT'), 0) AS "transferOut",
               COALESCE(SUM(m.qty_delta) FILTER (WHERE m.occurred_at >= ${start} AND m.reason = 'COUNT_ADJ'), 0) AS adjust,
               COALESCE(SUM(m.qty_delta), 0) AS closing
        FROM stock_movements m
        WHERE m.branch_id = ${branchId}::uuid AND m.occurred_at <= ${end} ${mine}
        GROUP BY m.product_id`,
      this.averageCosts(branchId),
    ]);
    const products = await this.prisma.stockProduct.findMany({
      where: { branchId, id: { in: rows.map((r) => r.productId) } },
      select: { id: true, nameEn: true, nameRu: true, nameTm: true, baseUnit: true, minQty: true },
    });
    const product = new Map(products.map((p) => [p.id, p]));
    const d = (v: unknown) => new Prisma.Decimal((v as Prisma.Decimal | null) ?? 0);
    const items = rows
      .filter((r) => product.has(r.productId))
      .map((r) => {
        const cost = costs.get(r.productId) ?? ZERO;
        const opening = d(r.opening);
        const closing = d(r.closing);
        const incoming = d(r.purchase).add(d(r.production)).add(d(r.transferIn)).add(d(r.returns));
        const outgoing = d(r.sale).add(d(r.productionOut)).add(d(r.waste)).add(d(r.transferOut));
        return {
          product: product.get(r.productId)!,
          avgCost: cost.toDecimalPlaces(4),
          opening,
          purchase: d(r.purchase),
          production: d(r.production),
          transferIn: d(r.transferIn),
          returns: d(r.returns),
          incoming,
          sale: d(r.sale),
          productionOut: d(r.productionOut),
          waste: d(r.waste),
          transferOut: d(r.transferOut),
          outgoing,
          adjust: d(r.adjust),
          closing,
          openingValue: opening.mul(cost).toDecimalPlaces(2),
          incomingValue: incoming.mul(cost).toDecimalPlaces(2),
          outgoingValue: outgoing.mul(cost).toDecimalPlaces(2),
          wasteValue: d(r.waste).mul(cost).toDecimalPlaces(2),
          closingValue: closing.mul(cost).toDecimalPlaces(2),
        };
      })
      .sort((a, b) => a.product.nameEn.localeCompare(b.product.nameEn));
    return { from: start, to: end, items };
  }

  /** Average cost, read from the ledger — never stored on the product. */
  private async averageCosts(branchId: string): Promise<Map<string, Prisma.Decimal>> {
    const rows = await this.prisma.stockMovement.groupBy({
      by: ['productId'],
      where: { branchId, ...(await pricedArrivals(this.prisma, { branchId })) },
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
}

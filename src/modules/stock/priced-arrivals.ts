import { Prisma } from '@prisma/client';

/**
 * Which movements say what a product costs: the ones that brought it in.
 *
 * A purchase counts together with its cancellation — the same source with the
 * opposite sign — so a cancelled arrival leaves no price behind. Of everything
 * else only what came in counts, and never what a cancellation itself gave
 * back (the cloud's `stock-documents.service.ts`): a write-off taken back is the same
 * goods returning, not goods arriving for free.
 */
const ARRIVED: Prisma.StockMovementWhereInput = {
  OR: [
    { sourceKind: 'PURCHASE_LINE', reason: 'PURCHASE' },
    { sourceKind: { notIn: ['PURCHASE_LINE', 'WASTE'] }, qtyDelta: { gt: 0 } },
  ],
};

/** The same rule for raw SQL; `a` is the alias of `stock_movements`. */
export const ARRIVED_SQL = Prisma.sql`(
  (a.source_kind = 'PURCHASE_LINE' AND a.reason = 'PURCHASE')
  OR (a.source_kind NOT IN ('PURCHASE_LINE', 'WASTE') AND a.qty_delta > 0)
)`;

/**
 * All arrivals, unless the cafe has restarted its books (`cost_from`): then
 * only what arrived after that moment. The ledger itself is never rewritten
 * (sync rule R10), so without this an old price — «5 kg for 320 000» — would
 * sit in the average for good.
 *
 * Add it to the branch or product filter of the sum:
 * `where: { branchId, ...(await pricedArrivals(prisma, { branchId })) }`.
 */
export async function pricedArrivals(
  db: { stockProduct: { findMany(args: Prisma.StockProductFindManyArgs): Promise<unknown> } },
  products: Prisma.StockProductWhereInput,
): Promise<Prisma.StockMovementWhereInput> {
  const rows = (await db.stockProduct.findMany({
    where: { ...products, costFrom: { not: null } },
    distinct: ['costFrom'],
    select: { costFrom: true },
  })) as { costFrom?: Date | null }[] | undefined;
  const restarts = (rows ?? []).flatMap((r) => (r.costFrom ? [r.costFrom] : []));
  if (!restarts.length) return ARRIVED;
  return {
    AND: [
      ARRIVED,
      {
        OR: [
          { product: { costFrom: null } },
          ...restarts.map((at) => ({ product: { costFrom: at }, occurredAt: { gt: at } })),
        ],
      },
    ],
  };
}

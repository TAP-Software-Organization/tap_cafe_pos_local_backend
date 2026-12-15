import { Prisma } from '@prisma/client';

/**
 * Which movements say what a product costs: the ones that brought it in.
 *
 * All of them, unless the cafe has restarted its books (`cost_from`): then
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
  if (!restarts.length) return { qtyDelta: { gt: 0 } };
  return {
    qtyDelta: { gt: 0 },
    OR: [
      { product: { costFrom: null } },
      ...restarts.map((at) => ({ product: { costFrom: at }, occurredAt: { gt: at } })),
    ],
  };
}

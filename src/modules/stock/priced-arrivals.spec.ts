import { pricedArrivals } from './priced-arrivals';

/**
 * A cafe that clears its store and types quantities and prices anew must not
 * find the old prices in the new average (Rasul, 15 Dec 2026, Lounge Bar).
 */
describe('which arrivals say what a product costs', () => {
  const db = (rows: unknown) => ({ stockProduct: { findMany: jest.fn().mockResolvedValue(rows) } });

  it('reads the whole ledger while nobody has restarted the books', async () => {
    expect(await pricedArrivals(db([]), { branchId: 'b1' })).toEqual({ qtyDelta: { gt: 0 } });
  });

  it('asks about the same products the sum is about', async () => {
    const d = db([]);
    await pricedArrivals(d, { branchId: 'b1' });
    expect(d.stockProduct.findMany.mock.calls[0][0].where).toEqual({ branchId: 'b1', costFrom: { not: null } });
  });

  it('takes only what came after the restart, and leaves other products alone', async () => {
    const at = new Date('2026-12-15T18:00:00.123Z');
    expect(await pricedArrivals(db([{ costFrom: at }]), { branchId: 'b1' })).toEqual({
      qtyDelta: { gt: 0 },
      OR: [{ product: { costFrom: null } }, { product: { costFrom: at }, occurredAt: { gt: at } }],
    });
  });
});

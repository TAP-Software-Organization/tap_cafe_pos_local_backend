import { randomUUID } from 'crypto';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';
import { SyncEngineService } from '../src/modules/sync/sync-engine.service';
import { OutboxEntry } from '../src/modules/sync/sync.types';

/// One row apply cannot land must not stop the ones behind it.
///
/// Apply used to halt at the first failure and retry it forever, so a cafe's
/// whole feed — orders, payments, menu — waited behind a single row, for days.
/// Three times in three months and a different cause each time: 42703 in
/// September, 23505 on 7 October, 23503 on 8 October. Whatever comes next will
/// be a fourth cause, which is why this is about the queue and not about any
/// one error.
describe('an entry apply cannot land', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let engine: SyncEngineService;

  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    engine = fixture.app.get(SyncEngineService);
  });

  const order = (over: Record<string, unknown> = {}) => ({
    id: randomUUID(),
    tenant_id: world.tenantId,
    branch_id: world.branchId,
    shift_id: world.shiftId,
    order_number: 1,
    order_type: 'TAKEAWAY',
    order_status: 'OPEN',
    subtotal: '0',
    discount_total: '0',
    tax_total: '0',
    delivery_fee: '0',
    booking_fee: '0',
    write_off_amount: '0',
    total: '0',
    amount_paid: '0',
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    ...over,
  });

  const entry = (id: bigint, payload: Record<string, unknown>, table = 'orders'): OutboxEntry => ({
    id,
    tableName: table,
    rowPk: JSON.stringify({ id: payload['id'] }),
    op: 'INSERT',
    payload,
    rowVersion: 1,
    origin: 'remote',
    occurredAt: new Date(),
  });

  /// A row this box can never apply as-is: a column its schema does not have.
  /// 42703 — the September jam, and the one failure none of the salvages can
  /// do anything about.
  const unapplicable = (id: bigint) =>
    entry(id, order({ a_column_from_the_future: 'x' }));

  const parked = () => fixture.prisma.syncParked.findMany({ orderBy: { entryId: 'asc' } });
  const orders = () => fixture.prisma.order.findMany();

  it('does not stop the entries behind it', async () => {
    // The whole card in one test.
    const good = order();

    const res = await engine.apply([unapplicable(1n), entry(2n, good)]);

    expect(res.parked).toBe(1);
    expect(res.applied).toBe(1);
    expect((await orders()).map((o) => o.id)).toContain(good.id);
  });

  it('moves the cursor past it, so the queue is never re-delivered', async () => {
    // Holding position was the old behaviour and the reason a cafe stayed
    // stuck: the same page came back forever.
    const res = await engine.apply([unapplicable(1n), entry(2n, order())]);

    expect(res.throughId).toBe(2n);
    expect(res.error).toBeUndefined();
  });

  it('keeps the whole entry, with the reason it was refused', async () => {
    await engine.apply([unapplicable(7n)]);

    const [row] = await parked();
    expect(row.entryId).toBe(7n);
    expect(row.tableName).toBe('orders');
    expect(row.errorCode).toBe('42703');
    expect(row.errorMessage).toContain('a_column_from_the_future');
    expect(row.attempts).toBe(1);
    // The payload is kept whole: a row that cannot be applied today may be
    // applicable after the box is migrated, and it is somebody's order.
    expect((row.payload as Record<string, unknown>)['order_number']).toBe(1);
  });

  it('counts the attempts rather than filling the table with copies', async () => {
    await engine.apply([unapplicable(7n)]);
    await engine.apply([unapplicable(7n)]);

    const rows = await parked();
    expect(rows).toHaveLength(1);
    expect(rows[0].attempts).toBeGreaterThanOrEqual(2);
  });

  it('is shown in the status, so a stuck box can be seen from outside', async () => {
    await engine.apply([unapplicable(7n)]);

    expect((await engine.getStatus()).parked).toBe(1);
  });

  it('lands on retry once the box can take it', async () => {
    // What makes parking a pause and not a bin. Here the obstacle is removed
    // the way a migration would remove it: the row becomes applicable.
    const good = order();
    await engine.apply([entry(9n, { ...good, a_column_from_the_future: 'x' })]);
    expect(await parked()).toHaveLength(1);

    await fixture.prisma.$executeRawUnsafe(
      `ALTER TABLE orders ADD COLUMN IF NOT EXISTS a_column_from_the_future text`,
    );
    try {
      const landed = await engine.retryParked();

      expect(landed).toBe(1);
      expect(await parked()).toHaveLength(0);
      expect((await orders()).map((o) => o.id)).toContain(good.id);
    } finally {
      await fixture.prisma.$executeRawUnsafe(
        `ALTER TABLE orders DROP COLUMN IF EXISTS a_column_from_the_future`,
      );
    }
  });

  it('forgets a parked entry that arrives again and lands', async () => {
    // The commonest way a parked row comes good: the peer sends the change
    // again, in a form that works.
    const good = order();
    await engine.apply([entry(11n, { ...good, a_column_from_the_future: 'x' })]);
    expect(await parked()).toHaveLength(1);

    await engine.apply([entry(11n, good)]);

    expect(await parked()).toHaveLength(0);
  });

  /// The 8 October jam itself.
  ///
  /// The server made a delivery for an order another box of the same branch
  /// had written, and this box had never received that order — the server only
  /// ever served it rows it had authored itself. `deliveries.order_id` is NOT
  /// NULL and unique, so nulling the reference is not available either: the
  /// child simply could not land, and everything behind it waited.
  describe('a row whose parent this box was never sent', () => {
    /// Exactly the columns `deliveries` has — this table carries no
    /// updated_at, and inventing one fails on 42703 long before the foreign
    /// key is ever checked.
    const delivery = (orderId: string) => ({
      id: randomUUID(),
      order_id: orderId,
      status: 'ASSIGNED',
      assigned_at: new Date().toISOString(),
    });

    it('fetches the parent from the peer and lands both', async () => {
      const parent = order({ order_type: 'DELIVERY' });
      // The peer has the order; this box has never been sent it.
      engine.setRowFetcher(async (table, id) =>
        table === 'orders' && id === parent.id ? entry(99n, parent) : null,
      );

      const res = await engine.apply([entry(5n, delivery(parent.id), 'deliveries')]);

      expect(res.parked).toBe(0);
      expect((await orders()).map((o) => o.id)).toContain(parent.id);
      expect(await fixture.prisma.delivery.findMany()).toHaveLength(1);
    });

    it('parks it when the peer cannot produce the parent either', async () => {
      // Which is the honest outcome, and still better than stopping: the rest
      // of the queue goes through and someone can see what is stuck.
      engine.setRowFetcher(async () => null);

      const res = await engine.apply([
        entry(5n, delivery(randomUUID()), 'deliveries'),
        entry(6n, order()),
      ]);

      expect(res.parked).toBe(1);
      expect(res.applied).toBe(1);
      expect((await parked())[0].errorCode).toBe('23503');
    });

    it('parks it when there is no peer to ask at all', async () => {
      // No fetcher is the state of things until the server half of R3 ships.
      const res = await engine.apply([entry(5n, delivery(randomUUID()), 'deliveries')]);

      expect(res.parked).toBe(1);
      expect(res.throughId).toBe(5n);
    });

    it('does not go hunting for a parent it was not missing', async () => {
      let asked = 0;
      engine.setRowFetcher(async () => {
        asked++;
        return null;
      });

      await engine.apply([entry(1n, order())]);

      expect(asked).toBe(0);
    });
  });

  it('parks nothing when everything lands', async () => {
    const res = await engine.apply([entry(1n, order()), entry(2n, order({ order_number: 2 }))]);

    expect(res.parked).toBe(0);
    expect(await parked()).toHaveLength(0);
  });
});

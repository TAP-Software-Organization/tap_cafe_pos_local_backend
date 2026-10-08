import { randomUUID } from 'crypto';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';
import { SyncEngineService } from '../src/modules/sync/sync-engine.service';

/// Provisioning a new box from a server snapshot.
///
/// The snapshot loads under `session_replication_role = replica`, which turns
/// off foreign keys and the capture trigger — but not unique indexes, which
/// Postgres enforces whatever the role says. The server has no per-shift order
/// counter and no one-live-bill-per-table rule, so its own data can hold two
/// orders this box cannot both accept. One such pair used to take down the
/// whole transaction and the box could not be provisioned at all.
describe('loading a provisioning snapshot', () => {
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

  /// One row as the server stores it: snake_case columns, text ids, every
  /// NOT NULL column present.
  const serverOrder = (over: Record<string, unknown> = {}) => ({
    id: randomUUID(),
    tenant_id: world.tenantId,
    branch_id: world.branchId,
    shift_id: world.shiftId,
    table_id: null,
    order_number: 1,
    order_type: 'TAKEAWAY',
    order_status: 'OPEN',
    subtotal: '0',
    discount_total: '0',
    tax_total: '0',
    delivery_fee: '0',
    booking_fee: '0',
    // Present because `INSERT … SELECT *` inserts an explicit NULL for a key
    // the snapshot leaves out — a column default does not rescue it. A real
    // snapshot carries every column for the same reason.
    write_off_amount: '0',
    total: '0',
    amount_paid: '0',
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    ...over,
  });

  const load = (rows: unknown[], name = 'orders') =>
    engine.applySnapshot({ cursor: '42', tables: [{ name, rows }] });

  const orders = () =>
    fixture.prisma.order.findMany({ orderBy: { orderNumber: 'asc' } });

  it('loads a clean snapshot', async () => {
    const n = await load([serverOrder(), serverOrder({ order_number: 2 })]);

    expect(n).toBe(2);
    expect((await orders()).map((o) => o.orderNumber)).toEqual([1, 2]);
  });

  it('resumes live sync from the snapshot cursor', async () => {
    await load([serverOrder()]);

    const status = await engine.getStatus();
    expect(status.lastPulledCursor).toBe('42');
  });

  it('keeps both orders when the server sent one number twice', async () => {
    // The whole point: before this, the transaction died here and provisioning
    // was impossible until someone fixed the server by hand.
    const a = serverOrder({ order_number: 7 });
    const b = serverOrder({ order_number: 7 });

    const n = await load([a, b]);

    expect(n).toBe(2);
    const landed = await orders();
    expect(landed).toHaveLength(2);
    expect(landed.map((o) => o.orderNumber)).toEqual([7, 8]);
    // Both are the server's orders, not one of them twice.
    expect(landed.map((o) => o.id).sort()).toEqual([a.id, b.id].sort());
  });

  it('moves the shift counter past a renumbered order', async () => {
    // Otherwise the first order rung up on the new box takes a number that is
    // already on a bill, and lands straight in the live clash path.
    await load([
      serverOrder({ order_number: 7 }),
      serverOrder({ order_number: 7 }),
    ]);

    const shift = await fixture.prisma.shift.findUniqueOrThrow({
      where: { id: world.shiftId },
    });
    expect(shift.lastOrderNumber).toBeGreaterThanOrEqual(8);
  });

  it('keeps both bills when the server had two live ones on a table', async () => {
    const a = serverOrder({ table_id: world.assignedTableId, order_type: 'DINE_IN' });
    const b = serverOrder({
      table_id: world.assignedTableId,
      order_type: 'DINE_IN',
      order_number: 2,
    });

    const n = await load([a, b]);

    expect(n).toBe(2);
    const landed = await orders();
    // One keeps the table, the other lands without one — the money and the
    // dishes are right on both, and staff can put it back later.
    expect(landed.filter((o) => o.tableId === world.assignedTableId)).toHaveLength(1);
    expect(landed.filter((o) => o.tableId === null)).toHaveLength(1);
  });

  it('says what it had to change', async () => {
    await load([
      serverOrder({ order_number: 7 }),
      serverOrder({ order_number: 7 }),
    ]);

    const conflicts = await fixture.prisma.syncConflict.findMany();
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0].note).toContain('renumbered');
    expect(conflicts[0].tableName).toBe('orders');
  });

  it('leaves no conflicts behind on a clean snapshot', async () => {
    await load([serverOrder(), serverOrder({ order_number: 2 })]);

    expect(await fixture.prisma.syncConflict.findMany()).toHaveLength(0);
  });

  it('records a salvaged row as the peer_s, so it is never pushed back', async () => {
    // Including the renumbered one. The live path deliberately pushes its new
    // number to the server; a box being provisioned has no business doing
    // that, and a snapshot row queued for push would be sent back as news.
    const a = serverOrder({ order_number: 7 });
    const b = serverOrder({ order_number: 7 });

    await load([a, b]);

    const states = await fixture.prisma.syncRowState.findMany({
      where: { tableName: 'orders' },
    });
    expect(states).toHaveLength(2);
    expect(states.every((s) => s.origin === 'remote')).toBe(true);

    // Scoped to these two rows: seeding the world queues plenty of its own.
    const queued = (
      await fixture.prisma.syncOutbox.findMany({ where: { tableName: 'orders' } })
    ).filter((o) => o.rowPk.includes(a.id) || o.rowPk.includes(b.id));
    expect(queued).toHaveLength(0);
  });

  it('refuses a duplicate it has no business guessing at', async () => {
    // Only orders have a salvage. Quietly dropping a row of anything else
    // would lose real data, so provisioning stops instead.
    const id = randomUUID();
    const dish = {
      id,
      tenant_id: world.tenantId,
      branch_id: world.branchId,
      category_id: world.categoryId,
      name: 'Plov',
      price: '10',
      is_available: true,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };

    await expect(load([dish, dish], 'dishes')).rejects.toThrow();
  });

  it('leaves nothing behind when it refuses', async () => {
    // Provisioning is all or nothing. A half-loaded box looks provisioned and
    // is not, and the next pull starts from a cursor that skips what is
    // missing — so the refusal has to take the good tables down with it.
    const dish = {
      id: randomUUID(),
      tenant_id: world.tenantId,
      branch_id: world.branchId,
      name: 'Plov',
      price: '10',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };

    await expect(
      engine.applySnapshot({
        cursor: '42',
        tables: [
          { name: 'orders', rows: [serverOrder()] },
          { name: 'dishes', rows: [dish, dish] },
        ],
      }),
    ).rejects.toThrow();

    expect(await orders()).toHaveLength(0);
    const status = await engine.getStatus();
    expect(status.lastPulledCursor).toBe('0');
  });
});

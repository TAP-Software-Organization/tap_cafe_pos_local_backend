import { randomUUID } from 'crypto';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';
import { SyncEngineService } from '../src/modules/sync/sync-engine.service';
import { OutboxEntry } from '../src/modules/sync/sync.types';

/// An order arriving from the server with a number this shift has already
/// given out.
///
/// The number is the box's own idea — the server has no per-shift counter and
/// no such rule, so it is free to send two orders that cannot both be #5 here.
/// Apply used to stop on the first one, and the cafe's whole feed stopped
/// behind it: orders, payments, menu, everything, until someone cleaned the
/// server by hand. That is what happened at Mado on 7 October.
describe('an order that clashes on its number', () => {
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

  /// An order the till opened here, holding the number the server will clash
  /// with.
  const ours = (orderNumber: number) =>
    fixture.prisma.order.create({
      data: {
        tenantId: world.tenantId,
        branchId: world.branchId,
        shiftId: world.shiftId,
        orderNumber,
        orderType: 'TAKEAWAY',
        orderStatus: 'OPEN',
        createdBy: world.cashierCtx.userId,
      },
    });

  /// What the server sends: a different order, same shift, same number.
  const fromServer = (
    orderNumber: number,
    over: Record<string, unknown> = {},
  ): OutboxEntry => {
    const id = randomUUID();
    return {
      id: 1n,
      tableName: 'orders',
      rowPk: JSON.stringify({ id }),
      op: 'INSERT',
      payload: {
        id,
        tenant_id: world.tenantId,
        branch_id: world.branchId,
        shift_id: world.shiftId,
        order_number: orderNumber,
        order_type: 'TAKEAWAY',
        order_status: 'OPEN',
        subtotal: '0',
        discount_total: '0',
        tax_total: '0',
        delivery_fee: '0',
        booking_fee: '0',
        total: '0',
        amount_paid: '0',
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        ...over,
      },
      rowVersion: 1,
      origin: 'remote',
      occurredAt: new Date(),
    };
  };

  const orderBy = (id: string) =>
    fixture.prisma.order.findUniqueOrThrow({ where: { id } });

  /// Postgres writes a jsonb key with a space after the colon, so the stored
  /// row_pk is `{"id": "…"}` and a JSON.stringify of the same object is not
  /// the same string. Match on the id itself rather than on its punctuation.
  const outboxFor = async (id: string) => {
    const rows = await fixture.prisma.syncOutbox.findMany({
      where: { tableName: 'orders' },
    });
    return rows.filter((r) => r.rowPk.includes(id));
  };

  it('applies the clashing order under the next free number', async () => {
    await ours(5);
    const incoming = fromServer(5);

    const result = await engine.apply([incoming]);

    expect(result.error).toBeUndefined();
    expect(result.applied).toBe(1);

    const landed = await orderBy(incoming.payload!['id'] as string);
    expect(landed.orderNumber).toBe(6);
    // And ours is untouched: the guest holding a slip that says 5 is right.
    const mine = await fixture.prisma.order.findFirst({
      where: { shiftId: world.shiftId, orderNumber: 5 },
    });
    expect(mine).not.toBeNull();
  });

  it('never stops the queue behind it', async () => {
    // The whole point. One unnumberable order used to hold back everything
    // the cafe had not yet received.
    await ours(5);
    const clash = fromServer(5);
    const after = { ...fromServer(9), id: 2n };

    const result = await engine.apply([clash, after]);

    expect(result.error).toBeUndefined();
    expect(result.applied).toBe(2);
    expect(result.throughId).toBe(2n);
    const later = await orderBy(after.payload!['id'] as string);
    expect(later.orderNumber).toBe(9);
  });

  it('moves the shift counter, so the till does not hand out the same number', async () => {
    // Without this the next order opened at the counter takes the number the
    // renumbered one just claimed, and lands straight back here.
    await ours(5);
    await engine.apply([fromServer(5)]);

    const shift = await fixture.prisma.shift.findUniqueOrThrow({
      where: { id: world.shiftId },
    });
    expect(shift.lastOrderNumber).toBeGreaterThanOrEqual(6);
  });

  it('tells the server the number it ended up with', async () => {
    // The first write carries the peer's origin and is deliberately not
    // re-emitted, so without an explicit local write the two sides would
    // disagree about the number forever and the server would keep sending
    // the old one.
    await ours(5);
    const incoming = fromServer(5);

    await engine.apply([incoming]);

    const queued = await outboxFor(incoming.payload!['id'] as string);
    expect(queued).not.toHaveLength(0);
    expect(queued.at(-1)!.payload).toMatchObject({ order_number: 6 });
  });

  it('writes down what it did', async () => {
    await ours(5);

    await engine.apply([fromServer(5)]);

    const conflicts = await fixture.prisma.syncConflict.findMany();
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0].note).toContain('renumbered');
    expect(conflicts[0].note).toContain('5');
    expect(conflicts[0].note).toContain('6');
  });

  it('leaves an order that does not clash exactly as it came', async () => {
    await ours(5);
    const incoming = fromServer(7);

    await engine.apply([incoming]);

    const landed = await orderBy(incoming.payload!['id'] as string);
    expect(landed.orderNumber).toBe(7);
    expect(await fixture.prisma.syncConflict.findMany()).toHaveLength(0);
  });

  it('counts from the shift counter when it is ahead of the orders', async () => {
    // They disagree after a clash has already been resolved once; taking only
    // the orders would hand out a number the counter has already promised.
    await ours(5);
    await fixture.prisma.shift.update({
      where: { id: world.shiftId },
      data: { lastOrderNumber: 11 },
    });

    const incoming = fromServer(5);
    await engine.apply([incoming]);

    expect((await orderBy(incoming.payload!['id'] as string)).orderNumber).toBe(12);
  });
});

/// An order the server put on a table this box already has a live bill on.
///
/// The box allows one open order per table and the server does not, so the
/// server can send a second at any time. Both cannot sit on the table here;
/// refusing the row loses somebody's bill.
describe('an order that clashes on its table', () => {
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

  const ourBill = (status: 'OPEN' | 'CLOSED' = 'OPEN') =>
    fixture.prisma.order.create({
      data: {
        tenantId: world.tenantId,
        branchId: world.branchId,
        shiftId: world.shiftId,
        tableId: world.assignedTableId,
        orderNumber: 1,
        orderType: 'DINE_IN',
        orderStatus: status,
        createdBy: world.cashierCtx.userId,
      },
    });

  const fromServer = (
    over: Record<string, unknown> = {},
    orderNumber = 2,
  ): OutboxEntry => {
    const id = randomUUID();
    return {
      id: 1n,
      tableName: 'orders',
      rowPk: JSON.stringify({ id }),
      op: 'INSERT',
      payload: {
        id,
        tenant_id: world.tenantId,
        branch_id: world.branchId,
        shift_id: world.shiftId,
        table_id: world.assignedTableId,
        order_number: orderNumber,
        order_type: 'DINE_IN',
        order_status: 'OPEN',
        subtotal: '0',
        discount_total: '0',
        tax_total: '0',
        delivery_fee: '0',
        booking_fee: '0',
        total: '0',
        amount_paid: '0',
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        ...over,
      },
      rowVersion: 1,
      origin: 'remote',
      occurredAt: new Date(),
    };
  };

  const orderBy = (id: string) =>
    fixture.prisma.order.findUniqueOrThrow({ where: { id } });

  it('applies the order without a table rather than refusing it', async () => {
    await ourBill();
    const incoming = fromServer();

    const result = await engine.apply([incoming]);

    expect(result.error).toBeUndefined();
    const landed = await orderBy(incoming.payload!['id'] as string);
    // The money and the dishes are right; only the table is missing, and a
    // human can put it back once one of the two bills is closed.
    expect(landed.tableId).toBeNull();
    expect(landed.orderStatus).toBe('OPEN');
  });

  it('leaves the bill that was already on the table alone', async () => {
    const mine = await ourBill();

    await engine.apply([fromServer()]);

    expect((await orderBy(mine.id)).tableId).toBe(world.assignedTableId);
  });

  it('never stops the queue behind it', async () => {
    await ourBill();
    const clash = fromServer();
    const after = { ...fromServer({}, 3), id: 2n };

    const result = await engine.apply([clash, after]);

    expect(result.error).toBeUndefined();
    expect(result.applied).toBe(2);
    expect(result.throughId).toBe(2n);
  });

  it('says which table it was, so staff can put it back', async () => {
    await ourBill();

    await engine.apply([fromServer()]);

    const [conflict] = await fixture.prisma.syncConflict.findMany();
    expect(conflict.note).toContain('detached');
    expect(conflict.note).toContain(world.assignedTableId);
  });

  it('keeps the table when the bill here is already closed', async () => {
    // Then there is no clash at all: the rule only counts live bills.
    await ourBill('CLOSED');
    const incoming = fromServer();

    await engine.apply([incoming]);

    expect((await orderBy(incoming.payload!['id'] as string)).tableId).toBe(
      world.assignedTableId,
    );
    expect(await fixture.prisma.syncConflict.findMany()).toHaveLength(0);
  });

  it('lets a second unanswered order sit on the table', async () => {
    // PENDING is excluded from the rule on purpose: several guests can scan
    // one table's QR before staff touch any of them.
    await ourBill();
    const incoming = fromServer({ order_status: 'PENDING' });

    await engine.apply([incoming]);

    expect((await orderBy(incoming.payload!['id'] as string)).tableId).toBe(
      world.assignedTableId,
    );
  });
});

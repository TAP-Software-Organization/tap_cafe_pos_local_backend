import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// Four tables pushed together for a banquet are one party: one bill, one
/// ticket, and afterwards four tables again.
describe('joining tables', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let token: string;

  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    token = fixture.tokenFor(world.cashierCtx);
  });

  const server = () => fixture.app.getHttpServer();

  const join = (headId: string, tableIds: string[]) =>
    request(server())
      .post(`/tables/tables/${headId}/join`)
      .set('Authorization', `Bearer ${token}`)
      .send({ tableIds });

  const split = (headId: string, tableIds?: string[]) =>
    request(server())
      .post(`/tables/tables/${headId}/split`)
      .set('Authorization', `Bearer ${token}`)
      .send(tableIds ? { tableIds } : {});

  const order = (tableId: string) =>
    request(server())
      .post('/orders')
      .set('Authorization', `Bearer ${token}`)
      .send({
        orderType: 'DINE_IN',
        tableId,
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
      });

  const table = (id: string) =>
    fixture.prisma.diningTable.findUniqueOrThrow({ where: { id } });

  it('joins a free table to another and says so', async () => {
    const res = await join(world.assignedTableId, [world.otherTableId]).expect(201);

    expect(res.body.joinedTables).toHaveLength(1);
    expect(res.body.joinedTables[0].name).toBe('Table 2');
    // Four seats and two: what the party seats once they are pushed together.
    expect(res.body.seats).toBe(6);
    expect((await table(world.otherTableId)).parentTableId).toBe(
      world.assignedTableId,
    );
  });

  // Rasul, 11 Dec 2026: «объединение столов если даже стол занят или
  // забронирован». The bill comes along as a bill of its own.
  it('joins a busy table and brings its bill to the head as a separate bill', async () => {
    const theirs = (await order(world.otherTableId).expect(201)).body;

    await join(world.assignedTableId, [world.otherTableId]).expect(201);

    expect((await table(world.otherTableId)).parentTableId).toBe(world.assignedTableId);
    const moved = await fixture.prisma.order.findUniqueOrThrow({ where: { id: theirs.id } });
    expect(moved.tableId).toBe(world.assignedTableId);
    // The head had no bill: the moved one becomes the party's bill.
    expect(moved.splitFromOrderId).toBeNull();
  });

  it('keeps two busy tables\' bills apart when they join', async () => {
    const head = (await order(world.assignedTableId).expect(201)).body;
    const theirs = (await order(world.otherTableId).expect(201)).body;

    await join(world.assignedTableId, [world.otherTableId]).expect(201);

    const moved = await fixture.prisma.order.findUniqueOrThrow({ where: { id: theirs.id } });
    expect(moved.tableId).toBe(world.assignedTableId);
    expect(moved.splitFromOrderId).toBe(head.id);
    const kept = await fixture.prisma.order.findUniqueOrThrow({ where: { id: head.id } });
    expect(Number(kept.total)).toBeGreaterThan(0);
    expect(kept.splitFromOrderId).toBeNull();
  });

  it('joins a table held by a booking', async () => {
    await fixture.prisma.reservation.create({
      data: {
        branchId: world.branchId,
        tableId: world.otherTableId,
        customerNameSnapshot: 'Guest',
        customerPhoneSnapshot: '+99365000000',
        reservedFor: new Date(Date.now() + 30 * 60_000),
        status: 'CONFIRMED',
      },
    });

    await join(world.assignedTableId, [world.otherTableId]).expect(201);
    expect((await table(world.otherTableId)).parentTableId).toBe(world.assignedTableId);
  });

  it('will not join a table from another hall', async () => {
    const otherHall = await fixture.prisma.hall.create({
      data: { branchId: world.branchId, name: 'Terrace' },
    });
    const outside = await fixture.prisma.diningTable.create({
      data: { hallId: otherHall.id, name: 'Terrace 1', maxPeople: 2 },
    });

    const res = await join(world.assignedTableId, [outside.id]).expect(400);
    expect(res.body.message).toContain('another hall');
  });

  it('will not build a chain of joins', async () => {
    const third = await fixture.prisma.diningTable.create({
      data: { hallId: (await table(world.assignedTableId)).hallId, name: 'Table 3' },
    });
    await join(world.assignedTableId, [world.otherTableId]).expect(201);

    // The joined table cannot itself become a head, and cannot be handed to
    // a second party.
    await join(world.otherTableId, [third.id]).expect(400);
    await join(third.id, [world.otherTableId]).expect(400);
  });

  it('refuses a join with nothing to join', async () => {
    await join(world.assignedTableId, [world.assignedTableId]).expect(400);
  });

  it('opens one bill for the party, whichever table is tapped', async () => {
    await join(world.assignedTableId, [world.otherTableId]).expect(201);

    const first = await order(world.assignedTableId).expect(201);
    const second = await order(world.otherTableId).expect(201);

    expect(second.body.id).toBe(first.body.id);
    expect(second.body.tableId).toBe(world.assignedTableId);
  });

  it('answers for a joined table with the party\'s order', async () => {
    await join(world.assignedTableId, [world.otherTableId]).expect(201);
    const opened = await order(world.assignedTableId).expect(201);

    const res = await request(server())
      .get('/orders/active')
      .query({ tableId: world.otherTableId })
      .set('Authorization', `Bearer ${token}`)
      .expect(200);

    // The endpoint wraps its answer so a client never decodes a bare null.
    expect(res.body.order.id).toBe(opened.body.id);
  });

  it("lists the party's orders under a joined table too", async () => {
    await join(world.assignedTableId, [world.otherTableId]).expect(201);
    const opened = await order(world.assignedTableId).expect(201);

    const res = await request(server())
      .get('/orders')
      .query({ tableId: world.otherTableId })
      .set('Authorization', `Bearer ${token}`)
      .expect(200);

    const ids = (res.body.items ?? res.body).map((o: { id: string }) => o.id);
    expect(ids).toContain(opened.body.id);
  });

  it('sits the guest tablet at the party\'s bill too', async () => {
    await join(world.assignedTableId, [world.otherTableId]).expect(201);
    const staffOrder = await order(world.assignedTableId).expect(201);

    const res = await request(server())
      .post('/public/orders')
      .send({
        tableId: world.otherTableId,
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
      })
      .expect(201);

    expect(res.body.id).toBe(staffOrder.body.id);
  });

  it('fills and empties the joined tables with the head', async () => {
    await join(world.assignedTableId, [world.otherTableId]).expect(201);

    await order(world.assignedTableId).expect(201);
    expect((await table(world.otherTableId)).status).toBe('OCCUPIED');
  });

  it('takes the party apart when the bill is settled', async () => {
    await join(world.assignedTableId, [world.otherTableId]).expect(201);
    const opened = await order(world.assignedTableId).expect(201);

    await request(server())
      .post(`/orders/${opened.body.id}/cancel`)
      .set('Authorization', `Bearer ${token}`)
      .send({ reason: 'Guest left' })
      .expect(201);

    const joined = await table(world.otherTableId);
    expect(joined.parentTableId).toBeNull();
    expect(joined.status).toBe('FREE');
  });

  it('takes the party apart on request, and frees what stood up', async () => {
    await join(world.assignedTableId, [world.otherTableId]).expect(201);

    const res = await split(world.assignedTableId).expect(201);

    expect(res.body.joinedTables).toEqual([]);
    expect(res.body.seats).toBe(4);
    const freed = await table(world.otherTableId);
    expect(freed.parentTableId).toBeNull();
    expect(freed.status).toBe('FREE');
  });

  it('can let one table go and keep the rest', async () => {
    const third = await fixture.prisma.diningTable.create({
      data: { hallId: (await table(world.assignedTableId)).hallId, name: 'Table 3' },
    });
    await join(world.assignedTableId, [world.otherTableId, third.id]).expect(201);

    const res = await split(world.assignedTableId, [third.id]).expect(201);

    expect(res.body.joinedTables.map((t: { id: string }) => t.id)).toEqual([
      world.otherTableId,
    ]);
  });

  it('refuses to split tables that are not part of this party', async () => {
    const stranger = await fixture.prisma.diningTable.create({
      data: { hallId: (await table(world.assignedTableId)).hallId, name: 'Table 9' },
    });

    await split(world.assignedTableId, [stranger.id]).expect(400);
  });

  it('keeps a waiter without the right out of it', async () => {
    const waiterToken = fixture.tokenFor(world.kitchenCtx);

    await request(server())
      .post(`/tables/tables/${world.assignedTableId}/join`)
      .set('Authorization', `Bearer ${waiterToken}`)
      .send({ tableIds: [world.otherTableId] })
      .expect(403);
  });

  it('shows the party on the floor plan as one table', async () => {
    await join(world.assignedTableId, [world.otherTableId]).expect(201);

    const res = await request(server())
      .get('/tables/floor-plan')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);

    const tables = res.body.halls.flatMap((h: { tables: unknown[] }) => h.tables);
    const head = tables.find(
      (t: { id: string }) => t.id === world.assignedTableId,
    );
    const joined = tables.find((t: { id: string }) => t.id === world.otherTableId);

    expect(head.joinedTables).toHaveLength(1);
    expect(head.seats).toBe(6);
    // Still in the payload, still pointing at its head: a client draws the
    // party once, but nothing has been hidden from it.
    expect(joined.parentTableId).toBe(world.assignedTableId);
  });
});

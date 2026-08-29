import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// The guest ate, asked for the bill, then changed their mind and ordered
/// again.
///
/// Everything here turns on one rule: **a printed bill is void the moment the
/// total moves.** The paper in the cashier's hand says one figure and the
/// guest now owes another, so the stamp comes off and the cashier is put back
/// on "print the bill" rather than being allowed to take the old sum.
///
/// The staff path is covered in `bill.e2e-spec`. This is the guest's own —
/// they order from the tablet at the table, which appends to the live order.
describe('ordering again after the bill was asked for', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let cashierToken: string;
  let waiterToken: string;

  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    cashierToken = fixture.tokenFor(world.cashierCtx);
    waiterToken = fixture.tokenFor(world.waiterCtx);
  });

  const server = () => fixture.app.getHttpServer();

  const guestOrders = (quantity = 1) =>
    request(server())
      .post('/public/orders')
      .send({
        tableId: world.assignedTableId,
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity }],
      });

  const requestBill = (orderId: string) =>
    request(server())
      .post(`/orders/${orderId}/bill`)
      .set('Authorization', `Bearer ${cashierToken}`);

  const pay = (orderId: string, amount: number) =>
    request(server())
      .post(`/orders/${orderId}/payments`)
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ type: 'CASH', amount });

  const reload = (id: string) =>
    fixture.prisma.order.findUniqueOrThrow({
      where: { id },
      include: { items: true },
    });

  /// Guest orders, a waiter takes it, the guest asks for the bill.
  async function billedTable(): Promise<{ id: string; total: number }> {
    const created = await guestOrders(2).expect(201);
    const id = created.body.id as string;

    await request(server())
      .post(`/orders/${id}/accept`)
      .set('Authorization', `Bearer ${waiterToken}`)
      .expect(201);
    await requestBill(id).expect(201);

    const order = await reload(id);
    expect(order.billRequestedAt).not.toBeNull();
    return { id, total: Number(order.total) };
  }

  it('the printed bill is voided when the guest orders again', async () => {
    const { id, total } = await billedTable();

    await guestOrders().expect(201);

    const after = await reload(id);
    expect(after.billRequestedAt).toBeNull();
    expect(Number(after.total)).toBeGreaterThan(total);
  });

  it('the new dish goes on the same bill, not a second one', async () => {
    const { id } = await billedTable();

    const second = await guestOrders().expect(201);

    expect(second.body.id).toBe(id);
    const orders = await fixture.prisma.order.findMany({
      where: { tableId: world.assignedTableId },
    });
    expect(orders).toHaveLength(1);
  });

  it('the new dish still waits for a waiter', async () => {
    // Asking for the bill does not make the guest's own additions trusted —
    // they queue for acceptance like any other follow-up.
    const { id } = await billedTable();

    await guestOrders().expect(201);

    const after = await reload(id);
    const waiting = after.items.filter((i) => i.lockedAt === null);
    expect(waiting).toHaveLength(1);
  });

  it('the order stays open and the table stays busy', async () => {
    const { id } = await billedTable();
    await guestOrders().expect(201);

    expect((await reload(id)).orderStatus).not.toBe('CLOSED');
    const table = await fixture.prisma.diningTable.findUniqueOrThrow({
      where: { id: world.assignedTableId },
    });
    expect(table.status).toBe('OCCUPIED');
  });

  it('the cashier can print the bill again, for the new figure', async () => {
    const { id } = await billedTable();
    await guestOrders().expect(201);

    await requestBill(id).expect(201);

    const after = await reload(id);
    expect(after.billRequestedAt).not.toBeNull();
  });

  describe('when the guest had already paid part of it', () => {
    it('what was paid stays paid and the remainder grows', async () => {
      const { id, total } = await billedTable();
      await pay(id, 10).expect(201);

      await guestOrders().expect(201);

      const after = await reload(id);
      expect(Number(after.amountPaid)).toBeCloseTo(10, 2);
      expect(Number(after.total)).toBeGreaterThan(total);
      // Still owed: the new food less what was already handed over.
      expect(Number(after.total) - Number(after.amountPaid)).toBeGreaterThan(0);
    });

    it('the bill is voided by the new dish even though money came in', async () => {
      const { id } = await billedTable();
      await pay(id, 10).expect(201);
      await requestBill(id).expect(201);

      await guestOrders().expect(201);

      expect((await reload(id)).billRequestedAt).toBeNull();
    });

    it('the rest can still be taken once the guest is really done', async () => {
      const { id } = await billedTable();
      await pay(id, 10).expect(201);
      await guestOrders().expect(201);

      const owed =
        Number((await reload(id)).total) - Number((await reload(id)).amountPaid);
      await pay(id, owed).expect(201);

      expect((await reload(id)).orderStatus).toBe('CLOSED');
    });
  });

  describe('when the bill was already settled', () => {
    it('ordering again opens a fresh bill rather than reopening the old one', async () => {
      // A closed order is finished. Re-opening it would put food the guest
      // has not paid for onto a bill the till has already reconciled.
      const { id, total } = await billedTable();
      await pay(id, total).expect(201);
      expect((await reload(id)).orderStatus).toBe('CLOSED');

      const second = await guestOrders().expect(201);

      expect(second.body.id).not.toBe(id);
      expect(second.body.orderStatus).toBe('PENDING');
    });

    it('the old bill is left exactly as it was settled', async () => {
      const { id, total } = await billedTable();
      await pay(id, total).expect(201);

      await guestOrders().expect(201);

      const old = await reload(id);
      expect(Number(old.total)).toBeCloseTo(total, 2);
      expect(Number(old.amountPaid)).toBeCloseTo(total, 2);
      expect(old.orderStatus).toBe('CLOSED');
    });

    it('the table is busy again on the new order', async () => {
      const { id, total } = await billedTable();
      await pay(id, total).expect(201);

      let table = await fixture.prisma.diningTable.findUniqueOrThrow({
        where: { id: world.assignedTableId },
      });
      expect(table.status).toBe('FREE');

      await guestOrders().expect(201);

      table = await fixture.prisma.diningTable.findUniqueOrThrow({
        where: { id: world.assignedTableId },
      });
      expect(table.status).toBe('OCCUPIED');
    });
  });
});

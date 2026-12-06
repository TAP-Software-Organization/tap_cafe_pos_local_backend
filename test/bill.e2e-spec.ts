import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// Closing an order is two moves at the counter: the bill prints, the guest
/// checks it, then they pay. The trap is a bill that stops matching what is
/// owed — a guest ordering a dessert after asking for it.
describe('requesting the bill', () => {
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

  const item = (quantity = 1) => ({
    itemType: 'DISH',
    dishId: world.dishId,
    quantity,
  });

  async function openOrder(): Promise<string> {
    const res = await request(fixture.app.getHttpServer())
      .post('/orders')
      .set('Authorization', `Bearer ${token}`)
      .send({ orderType: 'DINE_IN', tableId: world.assignedTableId, items: [item()] })
      .expect(201);
    return res.body.id;
  }

  const requestBill = (orderId: string) =>
    request(fixture.app.getHttpServer())
      .post(`/orders/${orderId}/bill`)
      .set('Authorization', `Bearer ${token}`);

  const reload = (id: string) =>
    fixture.prisma.order.findUniqueOrThrow({ where: { id } });

  it('records when the bill was asked for', async () => {
    const orderId = await openOrder();
    expect((await reload(orderId)).billRequestedAt).toBeNull();

    await requestBill(orderId).expect(201);

    expect((await reload(orderId)).billRequestedAt).not.toBeNull();
  });

  it('keeps the original time when the bill is printed again', async () => {
    // Reprinting is not a new request — the guest asked once.
    const orderId = await openOrder();
    await requestBill(orderId).expect(201);
    const first = (await reload(orderId)).billRequestedAt;

    await requestBill(orderId).expect(201);

    expect((await reload(orderId)).billRequestedAt?.getTime()).toBe(first?.getTime());
  });

  it('voids the bill when the guest orders more', async () => {
    // The printed paper says 10; the guest now owes 30. Clearing the stamp
    // puts the cashier back on "print the bill" instead of taking the old sum.
    const orderId = await openOrder();
    await requestBill(orderId).expect(201);
    expect((await reload(orderId)).billRequestedAt).not.toBeNull();

    await request(fixture.app.getHttpServer())
      .post(`/orders/${orderId}/items`)
      .set('Authorization', `Bearer ${token}`)
      .send(item(2))
      .expect(201);

    const after = await reload(orderId);
    expect(after.billRequestedAt).toBeNull();
    expect(Number(after.total)).toBe(30);
  });

  it('leaves the bill standing when nothing about the money changed', async () => {
    const orderId = await openOrder();
    await requestBill(orderId).expect(201);
    const stamped = (await reload(orderId)).billRequestedAt;

    // Sending to the kitchen moves the order along without touching the total.
    await request(fixture.app.getHttpServer())
      .post(`/orders/${orderId}/send-to-kitchen`)
      .set('Authorization', `Bearer ${token}`)
      .expect(201);

    expect((await reload(orderId)).billRequestedAt?.getTime()).toBe(stamped?.getTime());
  });

  it('prints a copy of a paid bill and leaves the closed order as it was', async () => {
    // A takeaway bag that left without its paper: the guest asks again after
    // paying. The copy is paper only — nothing about the order moves.
    const orderId = await openOrder();
    await requestBill(orderId).expect(201);
    const total = Number((await reload(orderId)).total);
    await request(fixture.app.getHttpServer())
      .post(`/orders/${orderId}/payments`)
      .set('Authorization', `Bearer ${token}`)
      .send({ type: 'CASH', amount: total })
      .expect(201);
    const closed = await reload(orderId);
    expect(closed.orderStatus).toBe('CLOSED');
    const items = await fixture.prisma.orderItem.findMany({
      where: { orderId },
      orderBy: { id: 'asc' },
    });

    await requestBill(orderId).expect(201);
    await requestBill(orderId).expect(201);

    const after = await reload(orderId);
    expect(after.orderStatus).toBe('CLOSED');
    expect(after.billRequestedAt?.getTime()).toBe(closed.billRequestedAt?.getTime());
    expect(after.billAmount?.toString()).toBe(closed.billAmount?.toString());
    expect(after.updatedAt.getTime()).toBe(closed.updatedAt.getTime());
    expect(
      await fixture.prisma.orderItem.findMany({ where: { orderId }, orderBy: { id: 'asc' } }),
    ).toEqual(items);
  });

  it('prints a copy of a bill that was paid without ever being asked for', async () => {
    const orderId = await openOrder();
    const total = Number((await reload(orderId)).total);
    await request(fixture.app.getHttpServer())
      .post(`/orders/${orderId}/payments`)
      .set('Authorization', `Bearer ${token}`)
      .send({ type: 'CASH', amount: total })
      .expect(201);

    await requestBill(orderId).expect(201);

    const after = await reload(orderId);
    expect(after.orderStatus).toBe('CLOSED');
    expect(after.billRequestedAt).toBeNull();
  });

  it('records the request even with no receipt printer wired up', async () => {
    // A cafe that has not plugged one in — or a demo — must still be able to
    // close an order.
    const branch = await fixture.prisma.branch.findUniqueOrThrow({
      where: { id: world.branchId },
    });
    expect(branch.receiptPrinterIp).toBeNull();

    const orderId = await openOrder();
    await requestBill(orderId).expect(201);

    expect((await reload(orderId)).billRequestedAt).not.toBeNull();
  });

  it('bills a cancelled order no more than a closed one', async () => {
    const orderId = await openOrder();
    await request(fixture.app.getHttpServer())
      .post(`/orders/${orderId}/cancel`)
      .set('Authorization', `Bearer ${token}`)
      .send({ reason: 'guest left' })
      .expect(201);

    const res = await requestBill(orderId).expect(400);
    expect(res.body.message).toMatch(/already closed/i);
  });

  /// Why an order came off is the only record of what happened — it is kept
  /// on the order and printed on the kitchen's cancel ticket. `MinLength(1)`
  /// on its own counts a string of spaces as a reason, so it is trimmed
  /// before it is measured.
  describe('the reason an order came off', () => {
    const cancel = (orderId: string, body: Record<string, unknown>) =>
      request(fixture.app.getHttpServer())
        .post(`/orders/${orderId}/cancel`)
        .set('Authorization', `Bearer ${token}`)
        .send(body);

    it('refuses a cancel with nothing written on it', async () => {
      const orderId = await openOrder();

      await cancel(orderId, { reason: '' }).expect(400);
      await cancel(orderId, {}).expect(400);
    });

    it('refuses a reason that is only spaces', async () => {
      const orderId = await openOrder();

      await cancel(orderId, { reason: '    ' }).expect(400);
    });

    it('keeps the reason, trimmed, where someone can read it later', async () => {
      const orderId = await openOrder();

      await cancel(orderId, { reason: '  гость ушёл  ' }).expect(201);

      const order = await fixture.prisma.order.findUniqueOrThrow({
        where: { id: orderId },
        select: { cancelledReason: true, orderStatus: true },
      });
      expect(order.orderStatus).toBe('CANCELLED');
      expect(order.cancelledReason).toBe('гость ушёл');
    });
  });
});

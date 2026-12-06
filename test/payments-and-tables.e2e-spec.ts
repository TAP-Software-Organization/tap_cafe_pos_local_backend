import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// Paying now closes the order and frees the table in one step — PAID and
/// DIRTY were removed. Money and floor state moving together is exactly the
/// kind of thing that is easy to half-break.
describe('payment closes the order and frees the table', () => {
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

  async function openOrder(): Promise<{ id: string; total: number }> {
    const res = await request(fixture.app.getHttpServer())
      .post('/orders')
      .set('Authorization', `Bearer ${token}`)
      .send({
        orderType: 'DINE_IN',
        tableId: world.assignedTableId,
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 2 }],
      })
      .expect(201);
    return { id: res.body.id, total: Number(res.body.total) };
  }

  const tableStatus = async () =>
    (await fixture.prisma.diningTable.findUniqueOrThrow({
      where: { id: world.assignedTableId },
    })).status;

  it('occupies the table as soon as an order is opened', async () => {
    await openOrder();

    expect(await tableStatus()).toBe('OCCUPIED');
  });

  it('closes the order and frees the table when the bill is covered', async () => {
    const order = await openOrder();

    await request(fixture.app.getHttpServer())
      .post(`/orders/${order.id}/payments`)
      .set('Authorization', `Bearer ${token}`)
      .send({ type: 'CASH', amount: order.total })
      .expect(201);

    const closed = await fixture.prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(closed.orderStatus).toBe('CLOSED');
    expect(closed.closedAt).not.toBeNull();
    expect(await tableStatus()).toBe('FREE');
  });

  it('leaves a part payment open', async () => {
    const order = await openOrder();

    await request(fixture.app.getHttpServer())
      .post(`/orders/${order.id}/payments`)
      .set('Authorization', `Bearer ${token}`)
      .send({ type: 'CASH', amount: order.total / 2 })
      .expect(201);

    const still = await fixture.prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(still.orderStatus).not.toBe('CLOSED');
    expect(await tableStatus()).toBe('OCCUPIED');
  });

  it('puts the order back in service when the settling payment is voided', async () => {
    // Closing on payment would otherwise trap a cashier's mistyped amount:
    // there would be nothing left to void, only a refund.
    const order = await openOrder();
    await request(fixture.app.getHttpServer())
      .post(`/orders/${order.id}/payments`)
      .set('Authorization', `Bearer ${token}`)
      .send({ type: 'CASH', amount: order.total })
      .expect(201);

    const payment = await fixture.prisma.orderPayment.findFirstOrThrow({
      where: { orderId: order.id, status: 'CAPTURED' },
    });
    await request(fixture.app.getHttpServer())
      .post(`/payments/${payment.id}/void`)
      .set('Authorization', `Bearer ${token}`)
      .expect(201);

    const reopened = await fixture.prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(reopened.orderStatus).toBe('READY');
    expect(reopened.closedAt).toBeNull();
    expect(await tableStatus()).toBe('OCCUPIED');
  });

  /// Оплаченный заказ ушедших гостей, за стол сели новые. Отмена той оплаты
  /// вернула бы старый заказ на занятый стол — бокс говорит об этом словами.
  it('refuses to void when the table already has a new order', async () => {
    const order = await openOrder();
    await request(fixture.app.getHttpServer())
      .post(`/orders/${order.id}/payments`)
      .set('Authorization', `Bearer ${token}`)
      .send({ type: 'CASH', amount: order.total })
      .expect(201);
    await openOrder();

    const payment = await fixture.prisma.orderPayment.findFirstOrThrow({
      where: { orderId: order.id, status: 'CAPTURED' },
    });
    const res = await request(fixture.app.getHttpServer())
      .post(`/payments/${payment.id}/void`)
      .set('Authorization', `Bearer ${token}`)
      .expect(400);
    expect(res.body.message).toContain('already has order');
    const still = await fixture.prisma.orderPayment.findUniqueOrThrow({ where: { id: payment.id } });
    expect(still.status).toBe('CAPTURED');
  });

  it('refuses to void a payment of a closed shift', async () => {
    const order = await openOrder();
    await request(fixture.app.getHttpServer())
      .post(`/orders/${order.id}/payments`)
      .set('Authorization', `Bearer ${token}`)
      .send({ type: 'CASH', amount: order.total })
      .expect(201);
    const payment = await fixture.prisma.orderPayment.findFirstOrThrow({
      where: { orderId: order.id, status: 'CAPTURED' },
    });
    await fixture.prisma.shift.update({
      where: { id: payment.shiftId },
      data: { status: 'CLOSED', closedAt: new Date() },
    });

    const res = await request(fixture.app.getHttpServer())
      .post(`/payments/${payment.id}/void`)
      .set('Authorization', `Bearer ${token}`)
      .expect(400);
    expect(res.body.message).toContain('shift');
  });

  it('says who took each payment', async () => {
    const order = await openOrder();
    await request(fixture.app.getHttpServer())
      .post(`/orders/${order.id}/payments`)
      .set('Authorization', `Bearer ${token}`)
      .send({ type: 'CASH', amount: order.total / 2 })
      .expect(201);

    const res = await request(fixture.app.getHttpServer())
      .get(`/orders/${order.id}/payments`)
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    expect(res.body).toHaveLength(1);
    expect(res.body[0]).toHaveProperty('createdByName');
    expect(res.body[0]).not.toHaveProperty('createdByUser');
  });

  it('refuses DIRTY, which is no longer a table status', async () => {
    await request(fixture.app.getHttpServer())
      .patch(`/tables/tables/${world.assignedTableId}/status`)
      .set('Authorization', `Bearer ${token}`)
      .send({ status: 'DIRTY' })
      .expect(400);
  });
});

/// Order numbers restart each shift and must never repeat inside one — the
/// kitchen and the receipt call an order by that number.
describe('order numbering', () => {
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

  it('gives every concurrent order its own number', async () => {
    // The old count()+1 was read outside any transaction: several waiters
    // submitting at once all saw the same count and wrote the same number.
    const responses = await Promise.all(
      Array.from({ length: 10 }, () =>
        request(fixture.app.getHttpServer())
          .post('/orders')
          .set('Authorization', `Bearer ${token}`)
          .send({
            orderType: 'TAKEAWAY',
            items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
          }),
      ),
    );

    const numbers = responses.map((r) => r.body.orderNumber);
    expect(responses.every((r) => r.status === 201)).toBe(true);
    expect(new Set(numbers).size).toBe(10);
  });
});

import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';
import { OrderJournalService } from '../src/modules/order-journal/order-journal.service';

/// Журнал действий: кто принял оплату, кто закрыл, кто отменил.
///
/// Владелец на Lounge Bar 6 декабря не мог сказать, кто закрыл заказ с собой:
/// оплата в базе была, а кто её провёл и с какой кассы — нигде. Каждое
/// действие пишет ровно одну строку, с сотрудником и устройством, в той же
/// транзакции, что и само действие.
describe('order journal', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let token: string;
  const server = () => fixture.app.getHttpServer();

  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    token = fixture.tokenFor(world.cashierCtx);
  });

  async function openOrder(): Promise<{ id: string; total: number; orderNumber: number }> {
    const res = await request(server())
      .post('/orders')
      .set('Authorization', `Bearer ${token}`)
      .set('X-Device', encodeURIComponent('Касса 2'))
      .send({
        orderType: 'TAKEAWAY',
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 2 }],
      })
      .expect(201);
    return { id: res.body.id, total: Number(res.body.total), orderNumber: res.body.orderNumber };
  }

  const eventsOf = (orderId: string, action?: string) =>
    fixture.prisma.orderEvent.findMany({
      where: { orderId, ...(action ? { action } : {}) },
      orderBy: { occurredAt: 'asc' },
    });

  it('writes who created the order, from which device', async () => {
    const order = await openOrder();
    const [created] = await eventsOf(order.id, 'order.created');
    expect(created.actorUserId).toBe(world.cashierCtx.userId);
    expect(created.actorName).toBe('Cashier');
    expect(created.device).toBe('Касса 2');
    expect(created.orderNumber).toBe(order.orderNumber);
    expect(created.branchId).toBe(world.cashierCtx.branchId);
  });

  it('writes one payment and one close, with the cashier and the money', async () => {
    const order = await openOrder();
    await request(server())
      .post(`/orders/${order.id}/payments`)
      .set('Authorization', `Bearer ${token}`)
      .send({ type: 'CASH', amount: order.total, givenAmount: order.total + 10 })
      .expect(201);

    const paid = await eventsOf(order.id, 'payment.captured');
    expect(paid).toHaveLength(1);
    expect(paid[0].actorUserId).toBe(world.cashierCtx.userId);
    expect(Number(paid[0].amount)).toBe(order.total);
    expect(paid[0].details).toMatchObject({ type: 'CASH', change: 10 });

    const closed = await eventsOf(order.id, 'order.closed');
    expect(closed).toHaveLength(1);
    expect(closed[0].details).toMatchObject({ by: 'payment' });
  });

  it('writes nothing for a payment the box refused', async () => {
    const order = await openOrder();
    await request(server())
      .post(`/orders/${order.id}/payments`)
      .set('Authorization', `Bearer ${token}`)
      .send({ type: 'CASH', amount: order.total + 100 })
      .expect(400);
    expect(await eventsOf(order.id, 'payment.captured')).toHaveLength(0);
  });

  it('writes a voided payment', async () => {
    const order = await openOrder();
    await request(server())
      .post(`/orders/${order.id}/payments`)
      .set('Authorization', `Bearer ${token}`)
      .send({ type: 'CASH', amount: order.total })
      .expect(201);
    const payment = await fixture.prisma.orderPayment.findFirstOrThrow({
      where: { orderId: order.id },
    });
    await request(server())
      .post(`/payments/${payment.id}/void`)
      .set('Authorization', `Bearer ${token}`)
      .expect(201);
    const voided = await eventsOf(order.id, 'payment.voided');
    expect(voided).toHaveLength(1);
    expect(Number(voided[0].amount)).toBe(order.total);
  });

  it('writes who cancelled the order and why', async () => {
    const order = await openOrder();
    await request(server())
      .post(`/orders/${order.id}/cancel`)
      .set('Authorization', `Bearer ${token}`)
      .send({ reason: 'Гость ушёл' })
      .expect(201);
    const cancelled = await eventsOf(order.id, 'order.cancelled');
    expect(cancelled).toHaveLength(1);
    expect(cancelled[0].actorUserId).toBe(world.cashierCtx.userId);
    expect(cancelled[0].details).toMatchObject({ reason: 'Гость ушёл' });
  });

  it('writes a cancelled dish, with the reason and who pays', async () => {
    const order = await openOrder();
    const item = await fixture.prisma.orderItem.findFirstOrThrow({ where: { orderId: order.id } });
    await request(server())
      .post(`/orders/${order.id}/send-to-kitchen`)
      .set('Authorization', `Bearer ${token}`);
    await fixture.prisma.orderItem.update({
      where: { id: item.id },
      data: { printedAt: new Date() },
    });
    await request(server())
      .post(`/orders/${order.id}/items/${item.id}/cancel`)
      .set('Authorization', `Bearer ${token}`)
      .send({ chargeGuest: false, reason: 'QUALITY', note: 'пересолено' })
      .expect(201);
    const cancelled = await eventsOf(order.id, 'item.cancelled');
    expect(cancelled).toHaveLength(1);
    expect(cancelled[0].details).toMatchObject({
      reason: 'QUALITY',
      note: 'пересолено',
      chargeGuest: false,
    });
  });

  it('writes nothing when the action it belongs to rolls back', async () => {
    const journal = fixture.app.get(OrderJournalService);
    const order = await openOrder();
    await expect(
      fixture.prisma.$transaction(async (tx) => {
        await journal.record(tx, world.cashierCtx, {
          action: 'order.closed',
          order: { id: order.id, orderNumber: order.orderNumber },
        });
        throw new Error('the action failed');
      }),
    ).rejects.toThrow('the action failed');
    expect(await eventsOf(order.id, 'order.closed')).toHaveLength(0);
  });

  it('serves the journal, newest first, filtered by order number', async () => {
    const order = await openOrder();
    await request(server())
      .post(`/orders/${order.id}/payments`)
      .set('Authorization', `Bearer ${token}`)
      .send({ type: 'CARD', amount: order.total })
      .expect(201);
    // Как у отчётов: журнал видит тот, кому открыты отчёты.
    const unseen = await request(server())
      .get('/order-events')
      .set('Authorization', `Bearer ${token}`);
    expect(unseen.status).toBe(403);
    const permission = await fixture.prisma.permission.create({
      data: { name: 'reports.view', groupName: 'reports' },
    });
    await fixture.prisma.rolePermission.create({
      data: { roleId: world.cashierCtx.roleId, permissionId: permission.id },
    });

    const res = await request(server())
      .get('/order-events')
      .query({ orderNumber: order.orderNumber })
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    const actions = res.body.map((e: { action: string }) => e.action);
    expect(actions).toContain('payment.captured');
    expect(actions).toContain('order.created');
    expect(actions[actions.length - 1]).toBe('order.created');
  });
});

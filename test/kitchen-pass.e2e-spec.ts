import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// The pass follows the dishes, not the bill.
///
/// A takeaway is paid for at the counter while it is still being cooked, and
/// paying closes the order. The queue was keyed on orderStatus, so the ticket
/// vanished mid-service with the food still in the pan — measured on the box:
/// before payment one ticket, after payment none. The roll-up gave up on a
/// closed order too, so the kitchen could not even mark it ready.
describe('what stays on the kitchen pass', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let token: string;
  let kitchenToken: string;

  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    token = fixture.tokenFor(world.cashierCtx);
    kitchenToken = fixture.tokenFor(world.kitchenCtx);
  });

  const server = () => fixture.app.getHttpServer();
  const as = (t: string) => (req: request.Test) => req.set('Authorization', `Bearer ${t}`);

  const queue = async () => {
    const res = await as(kitchenToken)(request(server()).get('/kitchen/queue')).expect(200);
    return res.body as { id: string; orderStatus: string }[];
  };

  const cooking = async (orderType = 'TAKEAWAY') => {
    const created = await as(token)(request(server()).post('/orders'))
      .send({
        orderType,
        ...(orderType === 'DINE_IN' ? { tableId: world.assignedTableId } : {}),
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
      })
      .expect(201);
    const id = created.body.id as string;
    await as(token)(request(server()).post(`/orders/${id}/send-to-kitchen`)).expect(201);
    return id;
  };

  const payInFull = async (orderId: string) => {
    await as(token)(request(server()).post(`/orders/${orderId}/bill`)).expect(201);
    const { total } = await fixture.prisma.order.findUniqueOrThrow({ where: { id: orderId } });
    await as(token)(request(server()).post(`/orders/${orderId}/payments`))
      .send({ type: 'CASH', amount: Number(total) })
      .expect(201);
  };

  const markEverythingReady = async (orderId: string) => {
    const items = await fixture.prisma.orderItem.findMany({ where: { orderId } });
    for (const item of items) {
      await as(kitchenToken)(
        request(server()).patch(`/kitchen/items/${item.id}/status`),
      )
        .send({ status: 'READY' })
        .expect(200);
    }
  };

  it('keeps a takeaway that was paid for while it cooked', async () => {
    const orderId = await cooking();
    expect(await queue()).toHaveLength(1);

    await payInFull(orderId);

    const after = await queue();
    expect(after).toHaveLength(1);
    expect(after[0].id).toBe(orderId);
    // Paid is paid: the money did not become a cooking state.
    expect(after[0].orderStatus).toBe('CLOSED');
  });

  it('lets the kitchen finish food that is already paid for', async () => {
    const orderId = await cooking();
    await payInFull(orderId);

    await markEverythingReady(orderId);

    const order = await fixture.prisma.order.findUniqueOrThrow({ where: { id: orderId } });
    // The clock the pass is judged on keeps running...
    expect(order.readyAt).toBeInstanceOf(Date);
    // ...and the bill stays settled.
    expect(order.orderStatus).toBe('CLOSED');
  });

  /// Раньше тикет оплаченного навынос ждал на раздаче, пока кто-нибудь
  /// нажмёт «подал», — и готовое блюдо висело там до конца суток: гость
  /// расплатился и ушёл, нажимать уже некому (Кристалл, заказ №5 от
  /// 8 декабря). У закрытого заказа готовое считается переданным само.
  it('takes the ticket off itself once a paid order is cooked', async () => {
    const orderId = await cooking();
    await payInFull(orderId);
    await markEverythingReady(orderId);

    expect(await queue()).toHaveLength(0);

    // А «подал» по старой привычке ничего не ломает.
    await as(token)(request(server()).post(`/orders/${orderId}/served`)).expect(201);
    expect(await queue()).toHaveLength(0);
  });

  it('does the same for a table paid before the food was carried out', async () => {
    const orderId = await cooking('DINE_IN');
    await payInFull(orderId);

    expect(await queue()).toHaveLength(1);

    await as(token)(request(server()).post(`/orders/${orderId}/served`)).expect(201);
    expect(await queue()).toHaveLength(0);
  });

  it('drops a cancelled order', async () => {
    const orderId = await cooking();

    await as(token)(request(server()).post(`/orders/${orderId}/cancel`))
      .send({ reason: 'Guest left' })
      .expect(201);

    expect(await queue()).toHaveLength(0);
  });

  it('never shows an order the kitchen was not told about', async () => {
    await as(token)(request(server()).post('/orders'))
      .send({
        orderType: 'TAKEAWAY',
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
      })
      .expect(201);

    expect(await queue()).toHaveLength(0);
  });

  /// A box that has been running since before servedAt existed has a pile of
  /// closed orders with no handover recorded. They must not all come back.
  it('leaves yesterday\'s settled bills where they are', async () => {
    const orderId = await cooking();
    await payInFull(orderId);
    await fixture.prisma.order.update({
      where: { id: orderId },
      data: { closedAt: new Date(Date.now() - 24 * 60 * 60 * 1000) },
    });

    expect(await queue()).toHaveLength(0);
  });
});

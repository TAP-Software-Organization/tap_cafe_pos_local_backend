import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// Гость передумал: просил привезти — приедет сам, или наоборот.
///
/// Тип заказа писался один раз, при создании, и поменять его было нечем.
/// Кассиру оставалось отменить заказ и набрать заново, потеряв номер, время
/// и то, что кухня уже готовит.
describe('moving an order between takeaway and delivery', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let token: string;

  beforeAll(async () => {
    await fixture.start();
  });
  afterAll(async () => {
    await fixture.stop();
  });

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    token = fixture.tokenFor(world.cashierCtx);
  });

  const server = () => fixture.app.getHttpServer();

  const open = async (
    orderType: 'TAKEAWAY' | 'DELIVERY' | 'DINE_IN',
    extra: Record<string, unknown> = {},
  ) => {
    const res = await request(server())
      .post('/orders')
      .set('Authorization', `Bearer ${token}`)
      .send({
        orderType,
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
        ...extra,
      })
      .expect(201);
    return res.body as { id: string; orderNumber: number; total: string };
  };

  const change = (orderId: string, body: Record<string, unknown>) =>
    request(server())
      .patch(`/orders/${orderId}/type`)
      .set('Authorization', `Bearer ${token}`)
      .send(body);

  const branchFee = async () => {
    const branch = await fixture.prisma.branch.findUniqueOrThrow({
      where: { id: world.cashierCtx.branchId },
    });
    return Number(branch.deliveryFee);
  };

  it('keeps the same order — number, items and all', async () => {
    const order = await open('TAKEAWAY');

    const res = await change(order.id, {
      orderType: 'DELIVERY',
      deliveryAddress: 'Мир 3, дом 8',
    }).expect(200);

    expect(res.body.id).toBe(order.id);
    expect(res.body.orderNumber).toBe(order.orderNumber);
    expect(res.body.orderType).toBe('DELIVERY');
    expect(res.body.items).toHaveLength(1);
  });

  it('charges for the trip once the order became a delivery', async () => {
    // Цену трипа говорит филиал, а не тот, кто набирает заказ.
    const fee = await branchFee();
    const order = await open('TAKEAWAY');

    const res = await change(order.id, {
      orderType: 'DELIVERY',
      deliveryAddress: 'Мир 3, дом 8',
    }).expect(200);

    expect(Number(res.body.deliveryFee)).toBe(fee);
    expect(Number(res.body.total)).toBe(Number(order.total) + fee);
  });

  it('takes the trip off the bill when the guest comes for it themselves', async () => {
    const fee = await branchFee();
    const order = await open('DELIVERY', { deliveryAddress: 'Мир 3, дом 8' });
    expect(Number(order.total)).toBeGreaterThan(0);

    const res = await change(order.id, { orderType: 'TAKEAWAY' }).expect(200);

    expect(Number(res.body.deliveryFee)).toBe(0);
    expect(Number(res.body.total)).toBe(Number(order.total) - fee);
  });

  it('remembers the address, so coming back does not ask for it again', async () => {
    const order = await open('DELIVERY', { deliveryAddress: 'Мир 3, дом 8' });

    await change(order.id, { orderType: 'TAKEAWAY' }).expect(200);
    const back = await change(order.id, { orderType: 'DELIVERY' }).expect(200);

    expect(back.body.deliveryAddress).toBe('Мир 3, дом 8');
  });

  it('refuses a delivery with nowhere to deliver to', async () => {
    const order = await open('TAKEAWAY');

    const res = await change(order.id, { orderType: 'DELIVERY' }).expect(400);

    expect(res.body.message).toContain('address');
  });

  it('refuses while a courier is carrying it', async () => {
    // Еда едет по городу, а касса сказала бы, что гость заберёт её сам.
    const order = await open('DELIVERY', { deliveryAddress: 'Мир 3, дом 8' });
    await fixture.prisma.delivery.create({
      data: { orderId: order.id, status: 'ASSIGNED' },
    });

    const res = await change(order.id, { orderType: 'TAKEAWAY' }).expect(400);

    expect(res.body.message).toContain('courier');
  });

  it('allows it after a run that was refused', async () => {
    // Отказавшийся курьер — не курьер в пути: заказ снова ничей.
    const order = await open('DELIVERY', { deliveryAddress: 'Мир 3, дом 8' });
    await fixture.prisma.delivery.create({
      data: { orderId: order.id, status: 'REJECTED' },
    });

    await change(order.id, { orderType: 'TAKEAWAY' }).expect(200);
  });

  it('refuses once money is in', async () => {
    // Доставку платят вперёд — курьер отдаёт кафе её стоимость на выдаче, —
    // и заказ при этом остаётся живым. Платёж лежит против суммы, которая
    // сейчас изменится, так что разбираться с деньгами надо до смены типа.
    const order = await open('DELIVERY', { deliveryAddress: 'Мир 3, дом 8' });
    await request(server())
      .post(`/orders/${order.id}/payments`)
      .set('Authorization', `Bearer ${token}`)
      .send({ type: 'CASH', amount: Number(order.total) })
      .expect(201);

    const res = await change(order.id, { orderType: 'TAKEAWAY' }).expect(400);

    expect(res.body.message).toContain('paid');
  });

  it('a takeaway paid in full is closed, and closed orders are not moved', async () => {
    // «С собой» оплачивают, пока еду пакуют, и полная оплата закрывает
    // заказ. Отказ тот же, но причина другая — и сказать её надо честно.
    const order = await open('TAKEAWAY');
    await request(server())
      .post(`/orders/${order.id}/payments`)
      .set('Authorization', `Bearer ${token}`)
      .send({ type: 'CASH', amount: Number(order.total) })
      .expect(201);

    const res = await change(order.id, {
      orderType: 'DELIVERY',
      deliveryAddress: 'Мир 3, дом 8',
    }).expect(400);

    expect(res.body.message).toContain('closed');
  });

  it('takes a dine-in order off its table (8 Dec 2026) and frees the table', async () => {
    const order = await open('DINE_IN', { tableId: world.assignedTableId });

    const res = await change(order.id, { orderType: 'TAKEAWAY' }).expect(200);

    expect(res.body.orderType).toBe('TAKEAWAY');
    expect(res.body.tableId).toBeNull();
    const table = await fixture.prisma.diningTable.findUniqueOrThrow({
      where: { id: world.assignedTableId },
    });
    expect(table.status).toBe('FREE');
  });

  it('says so when the order is already of that kind', async () => {
    const order = await open('TAKEAWAY');

    await change(order.id, { orderType: 'TAKEAWAY' }).expect(400);
  });
});

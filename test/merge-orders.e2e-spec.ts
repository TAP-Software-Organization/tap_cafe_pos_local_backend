import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// Расул, 8 дек 2026: «перенести заказ с собой в другой заказ с собой, и
/// доставка тоже так же». Один гость позвонил дважды — везти одним пакетом.
describe('merging a table-less order into another of the same kind', () => {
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

  const open = async (
    orderType: 'TAKEAWAY' | 'DELIVERY' | 'STAFF',
    extra: Record<string, unknown> = {},
    quantity = 1,
  ) => {
    const res = await request(server())
      .post('/orders')
      .set('Authorization', `Bearer ${token}`)
      .send({
        orderType,
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity }],
        ...extra,
      })
      .expect(201);
    return res.body as { id: string; orderNumber: number; total: string; subtotal: string };
  };

  const merge = (orderId: string, targetOrderId: string) =>
    request(server())
      .post(`/orders/${orderId}/merge`)
      .set('Authorization', `Bearer ${token}`)
      .send({ targetOrderId });

  const pay = (orderId: string, amount: number) =>
    request(server())
      .post(`/orders/${orderId}/payments`)
      .set('Authorization', `Bearer ${token}`)
      .send({ type: 'CASH', amount })
      .expect(201);

  it('moves every line into the target and cancels the source empty', async () => {
    const source = await open('TAKEAWAY', {}, 2);
    const target = await open('TAKEAWAY');

    const res = await merge(source.id, target.id).expect(201);

    expect(res.body.id).toBe(target.id);
    expect(res.body.orderNumber).toBe(target.orderNumber);
    expect(res.body.items).toHaveLength(2);
    expect(Number(res.body.subtotal)).toBe(Number(source.subtotal) + Number(target.subtotal));

    const gone = await fixture.prisma.order.findUniqueOrThrow({ where: { id: source.id } });
    expect(gone.orderStatus).toBe('CANCELLED');
    expect(Number(gone.total)).toBe(0);
    expect(gone.cancelledReason).toContain('Объединён');
    expect(await fixture.prisma.orderItem.count({ where: { orderId: source.id } })).toBe(0);
  });

  it('writes the merge into the journal of both orders', async () => {
    const source = await open('STAFF');
    const target = await open('STAFF');

    await merge(source.id, target.id).expect(201);

    const events = await fixture.prisma.orderEvent.findMany({
      where: { action: 'order.merged' },
    });
    expect(events.map((e) => e.orderId).sort()).toEqual([source.id, target.id].sort());
  });

  it('keeps the kitchen marks: a printed line is not printed again', async () => {
    const source = await open('TAKEAWAY');
    await request(server())
      .post(`/orders/${source.id}/send-to-kitchen`)
      .set('Authorization', `Bearer ${token}`)
      .expect(201);
    const printed = await fixture.prisma.orderItem.findFirstOrThrow({
      where: { orderId: source.id },
    });
    const target = await open('TAKEAWAY');

    await merge(source.id, target.id).expect(201);

    const moved = await fixture.prisma.orderItem.findUniqueOrThrow({ where: { id: printed.id } });
    expect(moved.orderId).toBe(target.id);
    expect(moved.printedAt).toEqual(printed.printedAt);
    expect(moved.roundNumber).toBeGreaterThan(1);
  });

  it('a delivery keeps the target address and charges the trip once', async () => {
    const branch = await fixture.prisma.branch.findUniqueOrThrow({
      where: { id: world.branchId },
    });
    const fee = Number(branch.deliveryFee);
    const source = await open('DELIVERY', { deliveryAddress: 'Мир 1' });
    const target = await open('DELIVERY', { deliveryAddress: 'Мир 2' });

    const res = await merge(source.id, target.id).expect(201);

    expect(res.body.deliveryAddress).toBe('Мир 2');
    const food = Number(source.subtotal) + Number(target.subtotal);
    expect(Number(res.body.subtotal)).toBe(food);
    // Одна поездка — с целевого; порог бесплатной доставки решает филиал.
    expect(Number(res.body.deliveryFee)).toBeLessThanOrEqual(fee);
    expect(Number(res.body.total)).toBeLessThanOrEqual(food + fee);
  });

  it('refuses orders of different kinds', async () => {
    const source = await open('TAKEAWAY');
    const target = await open('STAFF');

    const res = await merge(source.id, target.id).expect(400);
    expect(res.body.message).toContain('same kind');
  });

  it('refuses a table order — that one moves to a table', async () => {
    const dineIn = await request(server())
      .post('/orders')
      .set('Authorization', `Bearer ${token}`)
      .send({
        orderType: 'DINE_IN',
        tableId: world.otherTableId,
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
      })
      .expect(201);
    const target = await open('TAKEAWAY');

    await merge(dineIn.body.id, target.id).expect(400);
  });

  it('refuses a source with money on it', async () => {
    const source = await open('TAKEAWAY', {}, 2);
    const target = await open('TAKEAWAY');
    await pay(source.id, 1);

    const res = await merge(source.id, target.id).expect(400);
    expect(res.body.message).toContain('paid');
  });

  it('refuses a closed target', async () => {
    const source = await open('TAKEAWAY');
    const target = await open('TAKEAWAY');
    await pay(target.id, Number(target.total));

    await merge(source.id, target.id).expect(400);
    const still = await fixture.prisma.order.findUniqueOrThrow({ where: { id: source.id } });
    expect(still.orderStatus).not.toBe('CANCELLED');
  });

  it('refuses a source a courier is carrying, and a target the courier took', async () => {
    const a = await open('DELIVERY', { deliveryAddress: 'Мир 1' });
    const b = await open('DELIVERY', { deliveryAddress: 'Мир 2' });
    await fixture.prisma.delivery.create({ data: { orderId: a.id, status: 'ASSIGNED' } });
    await merge(a.id, b.id).expect(400);

    await fixture.prisma.delivery.create({ data: { orderId: b.id, status: 'PICKED_UP' } });
    const c = await open('DELIVERY', { deliveryAddress: 'Мир 3' });
    const res = await merge(c.id, b.id).expect(400);
    expect(res.body.message).toContain('courier');
  });

  it('refuses merging an order into itself', async () => {
    const a = await open('TAKEAWAY');
    await merge(a.id, a.id).expect(400);
  });

  it('the merged-away order leaves the working list', async () => {
    const source = await open('TAKEAWAY');
    const target = await open('TAKEAWAY');
    await merge(source.id, target.id).expect(201);

    const res = await request(server())
      .get('/orders?orderType=TAKEAWAY&settledToday=true')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    expect((res.body.items as { id: string }[]).map((o) => o.id)).toEqual([target.id]);
  });
});

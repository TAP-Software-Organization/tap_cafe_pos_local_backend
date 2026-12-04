import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// «Клиент не взял заказ» с кассы (4 Dec 2026).
///
/// Не все курьеры пользуются приложением, а рейс «не доставлен» отмечало
/// только оно. Курьер без приложения вернулся с едой — гость не взял трубку
/// или отказался у двери, — а касса не могла ни вернуть ему деньги, ни снять
/// заказ: «Еда вернулась» требовала FAILED, обычная отмена — пустой кассы
/// курьера. Теперь кассир говорит это сам.
describe('a delivery the guest did not take, said at the till', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let token: string;

  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    token = fixture.tokenFor(world.cashierCtx);
    await fixture.prisma.branch.update({
      where: { id: world.branchId },
      data: { deliveryFee: 10 },
    });
  });

  const server = () => fixture.app.getHttpServer();
  const auth = (req: request.Test) => req.set('Authorization', `Bearer ${token}`);

  const reload = (id: string) =>
    fixture.prisma.order.findUniqueOrThrow({
      where: { id },
      include: { payments: { orderBy: { createdAt: 'asc' } }, delivery: true },
    });

  async function deliveryWithCourier() {
    const res = await auth(request(server()).post('/orders'))
      .send({
        orderType: 'DELIVERY',
        deliveryAddress: 'Ashgabat, Oguzhan 12',
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 3 }],
      })
      .expect(201);
    const id = res.body.id as string;
    await auth(request(server()).post(`/orders/${id}/send-to-kitchen`)).expect(201);
    const user = await fixture.prisma.user.create({
      data: { tenantId: world.tenantId, phone: '+99365000001', username: 'Courier' },
    });
    const courier = await fixture.prisma.courier.create({
      data: { userId: user.id, branchId: world.branchId, vehicleType: 'BIKE' },
    });
    await auth(request(server()).post('/couriers/assign'))
      .send({ orderId: id, courierId: courier.id })
      .expect(201);
    const order = await reload(id);
    return { id, due: Number(order.total) - Number(order.deliveryFee) };
  }

  const courierReturned = (orderId: string, body: Record<string, unknown>) =>
    auth(request(server()).post(`/orders/${orderId}/courier-returned`)).send(body);

  it('pays the courier back, marks the run failed and cancels with the reason', async () => {
    const { id, due } = await deliveryWithCourier();
    await auth(request(server()).post(`/orders/${id}/payments`))
      .send({ type: 'CASH', amount: due })
      .expect(201);

    const res = await courierReturned(id, { notTaken: true }).expect(201);

    expect(res.body.orderStatus).toBe('CANCELLED');
    const order = await reload(id);
    expect(order.cancelledReason).toBe('Клиент не взял заказ');
    expect(Number(order.amountPaid)).toBe(0);
    expect(order.payments.map((p) => p.status)).toEqual(['CAPTURED', 'REFUNDED']);
    expect(order.delivery?.status).toBe('FAILED');
    expect(order.delivery?.failReason).toBe('NO_ANSWER');
    expect(order.delivery?.failedAt).not.toBeNull();
  });

  it('works when the courier paid nothing', async () => {
    const { id } = await deliveryWithCourier();

    await courierReturned(id, { notTaken: true }).expect(201);

    const order = await reload(id);
    expect(order.orderStatus).toBe('CANCELLED');
    expect(order.payments).toHaveLength(0);
  });

  it('without the flag, an unfailed run still cannot come back', async () => {
    // A till from before this never sends the flag: exactly as before.
    const { id } = await deliveryWithCourier();

    await courierReturned(id, {}).expect(400);
    expect((await reload(id)).orderStatus).not.toBe('CANCELLED');
  });

  it('a run the courier handed over is not the cashier’s to undo', async () => {
    const { id } = await deliveryWithCourier();
    await fixture.prisma.delivery.update({
      where: { orderId: id },
      data: { status: 'DELIVERED', deliveredAt: new Date() },
    });

    await courierReturned(id, { notTaken: true }).expect(400);
  });
});

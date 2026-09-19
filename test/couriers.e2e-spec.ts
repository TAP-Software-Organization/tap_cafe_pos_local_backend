import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// Couriers and the runs they carry. The tables had been in the schema since
/// the cloud snapshot arrived, but nothing ever wrote a row to them: an order
/// could be marked DELIVERY and then had nowhere to say who took it.
describe('couriers and deliveries', () => {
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
  const auth = (req: request.Test) => req.set('Authorization', `Bearer ${token}`);

  const takeOnCourier = (body: Record<string, unknown> = {}) =>
    auth(request(server()).post('/couriers')).send({
      phone: '+99365000001',
      username: 'Merdan',
      vehicleType: 'BIKE',
      ...body,
    });

  const placeDeliveryOrder = () =>
    auth(request(server()).post('/orders')).send({
      items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
      orderType: 'DELIVERY',
      deliveryAddress: 'Ashgabat, Oguzhan 12',
      deliveryFee: 10,
    });

  /// A courier and an order waiting to go out, already paired up.
  async function assignedRun() {
    const courier = (await takeOnCourier().expect(201)).body;
    const order = (await placeDeliveryOrder().expect(201)).body;
    const run = (
      await auth(request(server()).post('/deliveries/assign'))
        .send({ orderId: order.id, courierId: courier.id })
        .expect(201)
    ).body;
    return { courier, order, run };
  }

  const move = (runId: string, body: Record<string, unknown>) =>
    auth(request(server()).patch(`/deliveries/${runId}/status`)).send(body);

  describe('taking a courier on', () => {
    it('creates the account behind the phone', async () => {
      const res = await takeOnCourier().expect(201);

      expect(res.body.phone).toBe('+99365000001');
      expect(res.body.name).toBe('Merdan');
      expect(res.body.vehicleType).toBe('BIKE');
      expect(res.body.activeDeliveries).toBe(0);

      const user = await fixture.prisma.user.findUnique({
        where: { phone: '+99365000001' },
      });
      expect(user).not.toBeNull();
    });

    it('leaves an account with no PIN when none was given', async () => {
      await takeOnCourier().expect(201);
      const user = await fixture.prisma.user.findUniqueOrThrow({
        where: { phone: '+99365000001' },
      });
      expect(user.pinHash).toBeNull();
    });

    it('refuses to take the same phone on twice', async () => {
      await takeOnCourier().expect(201);
      await takeOnCourier().expect(409);
    });

    it('falls back to the phone when the courier has no name yet', async () => {
      const res = await takeOnCourier({ username: undefined }).expect(201);
      expect(res.body.name).toBe('+99365000001');
    });

    it('hides a courier who is no longer taking runs, unless asked', async () => {
      const courier = (await takeOnCourier().expect(201)).body;
      await auth(request(server()).patch(`/couriers/${courier.id}`))
        .send({ isActive: false })
        .expect(200);

      const visible = await auth(request(server()).get('/couriers')).expect(200);
      expect(visible.body).toHaveLength(0);

      const all = await auth(
        request(server()).get('/couriers?includeInactive=true'),
      ).expect(200);
      expect(all.body).toHaveLength(1);
    });
  });

  describe('handing an order over', () => {
    it('refuses an order that is not a delivery', async () => {
      const courier = (await takeOnCourier().expect(201)).body;
      const dineIn = (
        await auth(request(server()).post('/orders'))
          .send({
            items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
            orderType: 'DINE_IN',
            tableId: world.assignedTableId,
          })
          .expect(201)
      ).body;

      await auth(request(server()).post('/deliveries/assign'))
        .send({ orderId: dineIn.id, courierId: courier.id })
        .expect(400);
    });

    it('starts the run as ASSIGNED against that courier', async () => {
      const { run, courier } = await assignedRun();
      expect(run.status).toBe('ASSIGNED');
      expect(run.courier.id).toBe(courier.id);
      expect(run.pickedUpAt).toBeNull();
    });

    it('drops the order off the unassigned list once someone has it', async () => {
      const courier = (await takeOnCourier().expect(201)).body;
      const order = (await placeDeliveryOrder().expect(201)).body;

      const waiting = await auth(
        request(server()).get('/deliveries/unassigned'),
      ).expect(200);
      expect(waiting.body.map((o: { id: string }) => o.id)).toContain(order.id);

      await auth(request(server()).post('/deliveries/assign'))
        .send({ orderId: order.id, courierId: courier.id })
        .expect(201);

      const after = await auth(
        request(server()).get('/deliveries/unassigned'),
      ).expect(200);
      expect(after.body.map((o: { id: string }) => o.id)).not.toContain(order.id);
    });

    it('counts the run against the courier', async () => {
      const { courier } = await assignedRun();
      const list = await auth(request(server()).get('/couriers')).expect(200);
      expect(list.body.find((c: { id: string }) => c.id === courier.id).activeDeliveries).toBe(1);
    });
  });

  describe('moving a run along', () => {
    it('sends the order out when the courier takes it', async () => {
      const { run, order, courier } = await assignedRun();

      const res = await move(run.id, { status: 'PICKED_UP' }).expect(200);
      expect(res.body.status).toBe('PICKED_UP');
      expect(res.body.pickedUpAt).not.toBeNull();

      const stored = await fixture.prisma.order.findUniqueOrThrow({ where: { id: order.id } });
      expect(stored.orderStatus).toBe('OUT_FOR_DELIVERY');

      const busy = await fixture.prisma.courier.findUniqueOrThrow({ where: { id: courier.id } });
      expect(busy.isAvailable).toBe(false);
    });

    it('closes the order and frees the courier on arrival', async () => {
      const { run, order, courier } = await assignedRun();
      await move(run.id, { status: 'PICKED_UP' }).expect(200);

      const res = await move(run.id, { status: 'DELIVERED' }).expect(200);
      expect(res.body.deliveredAt).not.toBeNull();

      const stored = await fixture.prisma.order.findUniqueOrThrow({ where: { id: order.id } });
      expect(stored.orderStatus).toBe('DELIVERED');

      const free = await fixture.prisma.courier.findUniqueOrThrow({ where: { id: courier.id } });
      expect(free.isAvailable).toBe(true);
    });

    it('will not let a run arrive before it has been picked up', async () => {
      const { run } = await assignedRun();
      await move(run.id, { status: 'DELIVERED' }).expect(409);
    });

    it('will not move a run that has already arrived', async () => {
      const { run } = await assignedRun();
      await move(run.id, { status: 'PICKED_UP' }).expect(200);
      await move(run.id, { status: 'DELIVERED' }).expect(200);
      await move(run.id, { status: 'FAILED', failReason: 'nobody home' }).expect(409);
    });

    it('asks why a run failed', async () => {
      const { run } = await assignedRun();
      await move(run.id, { status: 'FAILED' }).expect(400);
      await move(run.id, { status: 'FAILED', failReason: '   ' }).expect(400);
    });

    it('leaves the order alone when a run fails, and frees the courier', async () => {
      const { run, order, courier } = await assignedRun();
      const before = await fixture.prisma.order.findUniqueOrThrow({ where: { id: order.id } });

      await move(run.id, { status: 'FAILED', failReason: 'nobody home' }).expect(200);

      const after = await fixture.prisma.order.findUniqueOrThrow({ where: { id: order.id } });
      expect(after.orderStatus).toBe(before.orderStatus);

      const free = await fixture.prisma.courier.findUniqueOrThrow({ where: { id: courier.id } });
      expect(free.isAvailable).toBe(true);
    });

    it('clears the failed attempt when the order goes out again', async () => {
      const { run, order } = await assignedRun();
      await move(run.id, { status: 'FAILED', failReason: 'nobody home' }).expect(200);

      const second = (await takeOnCourier({ phone: '+99365000002' }).expect(201)).body;
      const again = await auth(request(server()).post('/deliveries/assign'))
        .send({ orderId: order.id, courierId: second.id })
        .expect(201);

      expect(again.body.status).toBe('ASSIGNED');
      expect(again.body.failReason).toBeNull();
      expect(again.body.failedAt).toBeNull();
      expect(again.body.courier.id).toBe(second.id);
    });

    it('will not hand over an order that has already arrived', async () => {
      const { run, order } = await assignedRun();
      await move(run.id, { status: 'PICKED_UP' }).expect(200);
      await move(run.id, { status: 'DELIVERED' }).expect(200);

      const second = (await takeOnCourier({ phone: '+99365000002' }).expect(201)).body;
      await auth(request(server()).post('/deliveries/assign'))
        .send({ orderId: order.id, courierId: second.id })
        .expect(409);
    });
  });

  describe('letting a courier go', () => {
    it('refuses while they are still out', async () => {
      const { courier } = await assignedRun();
      await auth(request(server()).delete(`/couriers/${courier.id}`)).expect(409);
    });

    it('keeps the account behind them', async () => {
      const courier = (await takeOnCourier().expect(201)).body;
      await auth(request(server()).delete(`/couriers/${courier.id}`)).expect(200);

      expect(
        await fixture.prisma.courier.findUnique({ where: { id: courier.id } }),
      ).toBeNull();
      expect(
        await fixture.prisma.user.findUnique({ where: { phone: '+99365000001' } }),
      ).not.toBeNull();
    });
  });

  describe('listing runs', () => {
    it('narrows to the ones still in the air', async () => {
      const { run } = await assignedRun();
      await move(run.id, { status: 'PICKED_UP' }).expect(200);
      await move(run.id, { status: 'DELIVERED' }).expect(200);

      const all = await auth(request(server()).get('/deliveries')).expect(200);
      expect(all.body).toHaveLength(1);

      const active = await auth(
        request(server()).get('/deliveries?active=true'),
      ).expect(200);
      expect(active.body).toHaveLength(0);
    });
  });
});

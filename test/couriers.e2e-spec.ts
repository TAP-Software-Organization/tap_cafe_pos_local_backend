import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// Directed courier assignment from the till.
///
/// The box does not run the delivery itself: it names a courier, and the row
/// syncs up so the remote can notify them. Accepting, starting and arriving all
/// happen in the courier's own app and come back down as sync — which is why
/// nothing here moves a delivery past PENDING_ACCEPTANCE.
describe('assigning a courier', () => {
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

  /// A courier belongs to a branch and rides on a user account, so both have to
  /// exist before one can be named.
  async function makeCourier({
    phone = '+99365000001',
    username = 'Merdan',
    isActive = true,
    isOnline = false,
    isAvailable = false,
    branchId = world.branchId,
  }: Partial<{
    phone: string;
    username: string;
    isActive: boolean;
    isOnline: boolean;
    isAvailable: boolean;
    branchId: string;
  }> = {}) {
    const user = await fixture.prisma.user.create({
      data: { tenantId: world.tenantId, phone, username },
    });
    return fixture.prisma.courier.create({
      data: {
        userId: user.id,
        branchId,
        vehicleType: 'BIKE',
        isActive,
        isOnline,
        isAvailable,
      },
    });
  }

  const placeDelivery = () =>
    auth(request(server()).post('/orders')).send({
      items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
      orderType: 'DELIVERY',
      deliveryAddress: 'Ashgabat, Oguzhan 12',
      deliveryFee: 10,
    });

  const assign = (orderId: string, courierId: string) =>
    auth(request(server()).post('/couriers/assign')).send({ orderId, courierId });

  /// A delivery the kitchen has: the state a run can actually be given out in.
  /// Placing the order is not enough — until it has been sent, there is
  /// nothing for a courier to come and collect.
  const deliveryOnTheGo = async () => {
    const order = (await placeDelivery().expect(201)).body;
    await auth(
      request(server()).post(`/orders/${order.id}/send-to-kitchen`),
    ).expect(201);
    return order as { id: string };
  };

  describe('the roster', () => {
    const create = (body: Record<string, unknown> = {}) =>
      auth(request(server()).post('/couriers')).send({
        name: 'Merdan',
        phone: '65000001',
        password: 'ride1234',
        vehicle: 'BIKE',
        ...body,
      });

    it('takes a courier on with a login they can use', async () => {
      const res = await create().expect(201);

      expect(res.body).toMatchObject({ name: 'Merdan', vehicle: 'BIKE' });
      // Eight local digits become the full number the remote knows them by,
      // or the courier app would not find the account.
      expect(res.body.phone).toBe('+99365000001');

      const user = await fixture.prisma.user.findUniqueOrThrow({
        where: { phone: '+99365000001' },
      });
      expect(user.passwordHash).not.toBeNull();
    });

    it('takes the number however it is typed', async () => {
      await create({ phone: '+993 65 000002' }).expect(201);
      expect(
        await fixture.prisma.user.findUnique({ where: { phone: '+99365000002' } }),
      ).not.toBeNull();
    });

    it('refuses a number that already belongs to somebody', async () => {
      await create().expect(201);
      await create({ name: 'Someone else' }).expect(409);
    });

    it('will not take a password too short to be one', async () => {
      await create({ password: '12' }).expect(400);
    });

    it('edits the name and what they ride', async () => {
      const courier = (await create().expect(201)).body;

      const res = await auth(request(server()).patch(`/couriers/${courier.id}`))
        .send({ name: 'Merdan A.', vehicle: 'CAR' })
        .expect(200);

      expect(res.body).toMatchObject({ name: 'Merdan A.', vehicle: 'CAR' });
    });

    it('lets one go without losing the runs they carried', async () => {
      const courier = (await create().expect(201)).body;
      const order = await deliveryOnTheGo();
      await assign(order.id, courier.id).expect(201);

      await auth(request(server()).delete(`/couriers/${courier.id}`)).expect(200);

      // Deactivated, not deleted: the delivery still points at them.
      const stored = await fixture.prisma.courier.findUniqueOrThrow({
        where: { id: courier.id },
      });
      expect(stored.isActive).toBe(false);

      const run = await auth(
        request(server()).get(`/couriers/order/${order.id}`),
      ).expect(200);
      expect(run.body.courier.id).toBe(courier.id);
    });

    it('drops a deactivated courier out of the picker', async () => {
      const courier = (await create().expect(201)).body;
      await auth(request(server()).delete(`/couriers/${courier.id}`)).expect(200);

      await auth(request(server()).get('/couriers')).expect(200).expect([]);
    });

    it('still shows them to whoever is keeping the roster', async () => {
      const courier = (await create().expect(201)).body;
      await auth(request(server()).delete(`/couriers/${courier.id}`)).expect(200);

      const res = await auth(
        request(server()).get('/couriers?includeInactive=true'),
      ).expect(200);
      expect(res.body).toHaveLength(1);
      expect(res.body[0].isActive).toBe(false);
    });

    it('can be put back on the line', async () => {
      const courier = (await create().expect(201)).body;
      await auth(request(server()).delete(`/couriers/${courier.id}`)).expect(200);

      await auth(request(server()).patch(`/couriers/${courier.id}`))
        .send({ isActive: true })
        .expect(200);

      // Back in the picker, which is the list that matters.
      const res = await auth(request(server()).get('/couriers')).expect(200);
      expect(res.body).toHaveLength(1);
    });
  });

  describe('the picker', () => {
    it('offers the branch active couriers', async () => {
      await makeCourier();
      const res = await auth(request(server()).get('/couriers')).expect(200);

      expect(res.body).toHaveLength(1);
      expect(res.body[0]).toMatchObject({
        name: 'Merdan',
        phone: '+99365000001',
        vehicle: 'BIKE',
      });
    });

    it('leaves out one who is no longer riding', async () => {
      await makeCourier({ isActive: false });
      await auth(request(server()).get('/couriers')).expect(200).expect([]);
    });

    it('puts the ones online and free at the top', async () => {
      await makeCourier({ phone: '+99365000001', username: 'Idle' });
      await makeCourier({
        phone: '+99365000002',
        username: 'Ready',
        isOnline: true,
        isAvailable: true,
      });

      const res = await auth(request(server()).get('/couriers')).expect(200);
      expect(res.body.map((c: { name: string }) => c.name)).toEqual(['Ready', 'Idle']);
    });
  });

  describe('naming a courier', () => {
    it('waits for the courier to say yes', async () => {
      const courier = await makeCourier();
      const order = await deliveryOnTheGo();

      const res = await assign(order.id, courier.id).expect(201);

      expect(res.body.status).toBe('PENDING_ACCEPTANCE');
      expect(res.body.courier.id).toBe(courier.id);
      // The till does not declare the order out — that comes back from the
      // remote once the courier actually starts.
      const stored = await fixture.prisma.order.findUniqueOrThrow({
        where: { id: order.id },
      });
      expect(stored.orderStatus).not.toBe('OUT_FOR_DELIVERY');
    });

    /// A courier was being sent for food nobody had started. Worse at PENDING:
    /// that is the guest's request, which the cafe has not even accepted.
    it('refuses a run the kitchen has not been told about', async () => {
      const courier = await makeCourier();
      const order = (await placeDelivery().expect(201)).body;

      const res = await assign(order.id, courier.id).expect(400);
      expect(res.body.message).toContain('kitchen');
    });

    it('refuses a run on an order nobody has accepted yet', async () => {
      const courier = await makeCourier();
      const order = (await placeDelivery().expect(201)).body;
      await fixture.prisma.order.update({
        where: { id: order.id },
        data: { orderStatus: 'PENDING' },
      });

      await assign(order.id, courier.id).expect(400);
    });

    it('gives out the run once the kitchen has it', async () => {
      const courier = await makeCourier();
      const order = await deliveryOnTheGo();

      await assign(order.id, courier.id).expect(201);
    });

    it('refuses an order that is not going anywhere', async () => {
      const courier = await makeCourier();
      const dineIn = (
        await auth(request(server()).post('/orders'))
          .send({
            items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
            orderType: 'DINE_IN',
            tableId: world.assignedTableId,
          })
          .expect(201)
      ).body;

      await assign(dineIn.id, courier.id).expect(400);
    });

    it('refuses a courier who is not this branch', async () => {
      const otherBranch = await fixture.prisma.branch.create({
        data: { tenantId: world.tenantId, name: 'Other', address: 'x' },
      });
      const courier = await makeCourier({ branchId: otherBranch.id });
      const order = await deliveryOnTheGo();

      await assign(order.id, courier.id).expect(404);
    });

    it('refuses a courier who no longer rides', async () => {
      const courier = await makeCourier({ isActive: false });
      const order = await deliveryOnTheGo();

      await assign(order.id, courier.id).expect(404);
    });
  });

  describe('changing hands', () => {
    it('hands a rejected run to somebody else and clears the last attempt', async () => {
      const first = await makeCourier({ phone: '+99365000001', username: 'First' });
      const second = await makeCourier({ phone: '+99365000002', username: 'Second' });
      const order = await deliveryOnTheGo();

      await assign(order.id, first.id).expect(201);
      // As if the courier had turned it down on their phone and it synced back.
      await fixture.prisma.delivery.update({
        where: { orderId: order.id },
        data: { status: 'REJECTED', failedAt: new Date(), failReason: 'too far' },
      });

      const res = await assign(order.id, second.id).expect(201);

      expect(res.body.status).toBe('PENDING_ACCEPTANCE');
      expect(res.body.courier.id).toBe(second.id);
      expect(res.body.failedAt).toBeNull();
    });

    it('detaching frees the order for the next courier', async () => {
      const courier = await makeCourier();
      const order = await deliveryOnTheGo();
      await assign(order.id, courier.id).expect(201);

      await auth(
        request(server()).post(`/couriers/unassign/${order.id}`),
      ).expect(201);

      const res = await auth(
        request(server()).get(`/couriers/order/${order.id}`),
      ).expect(200);
      expect(res.body.courier).toBeNull();
      expect(res.body.status).toBe('REJECTED');
    });

    it('detaching an order nobody was carrying is not an error', async () => {
      const order = (await placeDelivery().expect(201)).body;
      await auth(
        request(server()).post(`/couriers/unassign/${order.id}`),
      ).expect(201);
    });
  });

  describe('reading one order', () => {
    it('says plainly that nobody has it', async () => {
      const order = (await placeDelivery().expect(201)).body;
      const res = await auth(
        request(server()).get(`/couriers/order/${order.id}`),
      ).expect(200);

      expect(res.body).toMatchObject({ status: null, courier: null });
    });

    it('does not answer for an order at another branch', async () => {
      const otherBranch = await fixture.prisma.branch.create({
        data: { tenantId: world.tenantId, name: 'Other', address: 'x' },
      });
      const stranger = await fixture.prisma.order.create({
        data: {
          tenantId: world.tenantId,
          branchId: otherBranch.id,
          orderNumber: 1,
          orderType: 'DELIVERY',
          deliveryAddress: 'elsewhere',
          createdBy: world.cashierCtx.userId,
        },
      });

      await auth(
        request(server()).get(`/couriers/order/${stranger.id}`),
      ).expect(404);
    });
  });
});

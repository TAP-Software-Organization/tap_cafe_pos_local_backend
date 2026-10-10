import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// The order's own status, rolled up from its dishes.
///
/// It only ever moved forward: once every dish was up the order went READY
/// and stayed there, so a dish added afterwards left the floor reading
/// "ready" over an order with something still in the pan.
describe('the status an order shows', () => {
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

  const statusOf = async (id: string) =>
    (await fixture.prisma.order.findUniqueOrThrow({ where: { id } })).orderStatus;

  const cooking = async () => {
    const created = await as(token)(request(server()).post('/orders'))
      .send({
        orderType: 'DINE_IN',
        tableId: world.assignedTableId,
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
      })
      .expect(201);
    const id = created.body.id as string;
    await as(token)(request(server()).post(`/orders/${id}/send-to-kitchen`)).expect(201);
    return id;
  };

  /// Only the lines the kitchen was actually given: a guest's unaccepted
  /// addition is not on its screen to mark.
  const allReady = async (orderId: string) => {
    const items = await fixture.prisma.orderItem.findMany({
      where: { orderId, lockedAt: { not: null } },
    });
    for (const item of items) {
      await as(kitchenToken)(request(server()).patch(`/kitchen/items/${item.id}/status`))
        .send({ status: 'READY' })
        .expect(200);
    }
  };

  const addDish = (orderId: string) =>
    as(token)(request(server()).post(`/orders/${orderId}/items`))
      .send({ itemType: 'DISH', dishId: world.altDishId, quantity: 1 })
      .expect(201);

  it('goes ready when the last dish is up', async () => {
    const orderId = await cooking();

    await allReady(orderId);

    expect(await statusOf(orderId)).toBe('READY');
  });

  it('comes back out of ready when a dish is added to it', async () => {
    const orderId = await cooking();
    await allReady(orderId);
    expect(await statusOf(orderId)).toBe('READY');

    await addDish(orderId);

    // Something is in the pan again, and the floor should read that.
    expect(await statusOf(orderId)).toBe('COOKING');
  });

  it('goes ready again when the new dish is up too', async () => {
    const orderId = await cooking();
    await allReady(orderId);
    await addDish(orderId);

    await allReady(orderId);

    expect(await statusOf(orderId)).toBe('READY');
  });

  /// The guest waited until the last dish was up, so that is the moment the
  /// order was ready — not the first time it briefly was.
  it('remembers when it was last ready, not the first time', async () => {
    const orderId = await cooking();
    await allReady(orderId);
    const first = (await fixture.prisma.order.findUniqueOrThrow({ where: { id: orderId } })).readyAt;
    await addDish(orderId);
    await new Promise((r) => setTimeout(r, 20));

    await allReady(orderId);

    const again = (await fixture.prisma.order.findUniqueOrThrow({ where: { id: orderId } })).readyAt;
    expect(again!.getTime()).toBeGreaterThan(first!.getTime());
  });

  /// A dish a guest adds from the table tablet is not the kitchen's until a
  /// waiter accepts it. The kitchen finishing everything it was told about is
  /// the order being ready, whatever is still waiting for an answer.
  it('is ready when the kitchen has finished what it was given', async () => {
    const orderId = await cooking();
    await fixture.prisma.orderItem.create({
      data: {
        orderId,
        itemType: 'DISH',
        dishId: world.altDishId,
        nameSnapshot: 'Guest addition',
        priceSnapshot: 10,
        unitPrice: 10,
        totalPrice: 10,
        quantity: 1,
      },
    });

    // The kitchen marks its own line up; the guest's line is nobody's yet.
    await allReady(orderId);

    expect(await statusOf(orderId)).toBe('READY');
  });
});

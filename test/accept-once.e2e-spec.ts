import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// Two waiters had the same unaccepted order open, and both pressed «принять»
/// (Расул, 13 Dec 2026). Accepting is one step that happens once: the second
/// press is told it is already done and changes nothing.
describe('accepting an order twice', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let waiterToken: string;

  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    waiterToken = fixture.tokenFor(world.waiterCtx);
  });

  const server = () => fixture.app.getHttpServer();

  const guestOrders = () =>
    request(server())
      .post('/public/orders')
      .send({
        tableId: world.assignedTableId,
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
      })
      .expect(201);

  const accept = (orderId: string, path = 'accept') =>
    request(server())
      .post(`/orders/${orderId}/${path}`)
      .set('Authorization', `Bearer ${waiterToken}`);

  const journal = (orderId: string, action: string) =>
    fixture.prisma.orderEvent.count({ where: { orderId, action } });

  it('two presses at once accept the order once', async () => {
    const orderId = (await guestOrders()).body.id as string;

    const [a, b] = await Promise.all([accept(orderId), accept(orderId)]);

    // One wins; the other is refused — 409 when it lost the race inside the
    // write, 400 when it read the order after the first had finished.
    const statuses = [a.status, b.status].sort();
    expect(statuses[0]).toBe(201);
    expect([400, 409]).toContain(statuses[1]);
    expect(await journal(orderId, 'order.accepted')).toBe(1);
    const items = await fixture.prisma.orderItem.findMany({ where: { orderId } });
    expect(items).toHaveLength(1);
  });

  it('a press after the other waiter accepted is refused', async () => {
    const orderId = (await guestOrders()).body.id as string;
    await accept(orderId).expect(201);

    const late = await accept(orderId);

    expect(late.status).toBeGreaterThanOrEqual(400);
    expect(await journal(orderId, 'order.accepted')).toBe(1);
  });

  it('new guest lines are accepted once, too', async () => {
    const orderId = (await guestOrders()).body.id as string;
    await accept(orderId).expect(201);
    await guestOrders();

    const [a, b] = await Promise.all([
      accept(orderId, 'accept-items'),
      accept(orderId, 'accept-items'),
    ]);

    // One wins; the other is refused — 409 when it lost the race inside the
    // write, 400 when it read the order after the first had finished.
    const statuses = [a.status, b.status].sort();
    expect(statuses[0]).toBe(201);
    expect([400, 409]).toContain(statuses[1]);
    expect(await journal(orderId, 'order.pending_accepted')).toBe(1);
    const items = await fixture.prisma.orderItem.findMany({ where: { orderId } });
    expect(items).toHaveLength(2);
  });
});

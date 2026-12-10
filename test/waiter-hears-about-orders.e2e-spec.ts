import request from 'supertest';
import { AppFixture } from './app-fixture';
import { RealtimeGateway } from '../src/modules/realtime/realtime.gateway';
import { TestWorld, buildWorld } from './seed-fixture';

/// Who is told when an order moves.
///
/// Events went to the waiters assigned to the table and to the desk. On a box
/// with no assignments made — which is every box until someone fills the
/// section plan in — a waiter heard nothing at all and had to pull the list
/// down by hand. A takeaway has no table to be assigned to in the first place.
describe('telling the waiter their order moved', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let pushed: { ids: string[]; payload: unknown }[];

  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    pushed = [];
    jest
      .spyOn(fixture.app.get(RealtimeGateway), 'notifyUsers')
      .mockImplementation((ids: string[], payload: unknown) => {
        pushed.push({ ids, payload });
      });
  });

  const server = () => fixture.app.getHttpServer();

  const orderAs = async (ctx: TestWorld['waiterCtx'], body: object) => {
    const res = await request(server())
      .post('/orders')
      .set('Authorization', `Bearer ${fixture.tokenFor(ctx)}`)
      .send(body)
      .expect(201);
    return res.body.id as string;
  };

  const heardBy = (userId: string) =>
    pushed.some((p) => p.ids.includes(userId));

  it('reaches them for a takeaway, which has no table at all', async () => {
    await orderAs(world.waiterCtx, {
      orderType: 'TAKEAWAY',
      items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
    });

    expect(heardBy(world.waiterCtx.userId)).toBe(true);
  });

  it('still reaches the desk', async () => {
    await orderAs(world.waiterCtx, {
      orderType: 'TAKEAWAY',
      items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
    });

    expect(heardBy(world.cashierCtx.userId)).toBe(true);
  });

  it('carries the order itself, which is what the app reads', async () => {
    const orderId = await orderAs(world.waiterCtx, {
      orderType: 'TAKEAWAY',
      items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
    });

    const withOrder = pushed.find(
      (p) => (p.payload as { order?: { id?: string } }).order?.id === orderId,
    );
    expect(withOrder).toBeDefined();
  });
  /// Rasul, 10 Dec 2026: a table the till opened has no waiter on it, and
  /// «готово» used to reach nobody. Now every waiter on the floor hears it.
  const cookUp = async (tableId: string, as: TestWorld['cashierCtx']) => {
    const orderId = await orderAs(as, {
      orderType: 'DINE_IN',
      tableId,
      items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
    });
    const token = fixture.tokenFor(as);
    await request(server())
      .post(`/orders/${orderId}/send-to-kitchen`)
      .set('Authorization', `Bearer ${token}`)
      .expect(201);
    const item = await fixture.prisma.orderItem.findFirstOrThrow({ where: { orderId } });
    pushed = [];
    await request(server())
      .patch(`/kitchen/items/${item.id}/status`)
      .set('Authorization', `Bearer ${fixture.tokenFor(world.kitchenCtx)}`)
      .send({ status: 'READY' })
      .expect(200);
    return pushed.filter((p) => (p.payload as { type?: string }).type === 'ORDER_ITEM_READY');
  };

  it('tells every waiter a dish is up on a table nobody is assigned to', async () => {
    const ready = await cookUp(world.otherTableId, world.cashierCtx);
    expect(ready.some((p) => p.ids.includes(world.waiterCtx.userId))).toBe(true);
  });

  it('keeps it to the table waiter when the table has one', async () => {
    const other = await fixture.prisma.user.create({
      data: { tenantId: world.tenantId, username: 'Other waiter', phone: `+9936${Date.now() % 10000000}` },
    });
    const role = await fixture.prisma.role.findFirstOrThrow({ where: { name: 'WAITER' } });
    await fixture.prisma.userRole.create({
      data: { userId: other.id, roleId: role.id, branchId: world.branchId, isActive: true },
    });
    const ready = await cookUp(world.assignedTableId, world.cashierCtx);
    expect(ready.some((p) => p.ids.includes(world.waiterCtx.userId))).toBe(true);
    expect(ready.some((p) => p.ids.includes(other.id))).toBe(false);
  });
});

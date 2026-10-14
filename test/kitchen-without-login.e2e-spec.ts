import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// The kitchen screen signs in to nothing.
///
/// A screen on the pass is used by whoever is cooking, all shift, with wet
/// hands; a phone number and a PIN bought nothing, because somebody signed
/// in once and the screen stayed signed in anyway. It reads the box the way
/// the table tablet does — the box is on the cafe's own network and is not
/// reachable from outside it.
///
/// What a cook does is here. What a manager does — adding a station,
/// editing the menu — is not, and still needs the till's login.
describe('the kitchen screen, with no sign-in', () => {
  const fixture = new AppFixture();
  let world: TestWorld;

  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
  });

  /// No Authorization header anywhere in here — that is the point.
  const api = () => request(fixture.app.getHttpServer());

  /// An order the kitchen has been told about, with one line on it.
  const onThePass = async () => {
    const order = await fixture.prisma.order.create({
      data: {
        tenantId: world.tenantId,
        branchId: world.branchId,
        orderNumber: 701,
        orderType: 'DINE_IN',
        tableId: world.assignedTableId,
        orderStatus: 'SENT_TO_KITCHEN',
        sentAt: new Date(),
        items: {
          create: [
            {
              itemType: 'DISH',
              dishId: world.dishId,
              kitchenStationId: world.stationId,
              nameSnapshot: 'Plov',
              priceSnapshot: 20,
              quantity: 1,
              unitPrice: 20,
              totalPrice: 20,
              lockedAt: new Date(),
            },
          ],
        },
      },
      include: { items: true },
    });
    return order;
  };

  it('lists the stations a screen can stand at', async () => {
    const res = await api().get('/public/kitchen/stations').expect(200);

    expect(res.body.map((s: any) => s.id)).toContain(world.stationId);
  });

  it('shows the queue', async () => {
    await onThePass();

    const res = await api().get('/public/kitchen/queue').expect(200);

    expect(res.body.map((t: any) => t.orderNumber)).toContain(701);
  });

  it('shows one station its own share', async () => {
    await onThePass();

    const res = await api()
      .get(`/public/kitchen/queue?stationId=${world.stationId}`)
      .expect(200);

    expect(res.body.map((t: any) => t.orderNumber)).toContain(701);
  });

  it('moves a line along', async () => {
    const order = await onThePass();

    await api()
      .patch(`/public/kitchen/items/${order.items[0].id}/status`)
      .send({ status: 'READY' })
      .expect(200);

    const line = await fixture.prisma.orderItem.findUniqueOrThrow({
      where: { id: order.items[0].id },
    });
    expect(line.kitchenStatus).toBe('READY');
  });

  it('asks the cashier to settle a line it cannot make', async () => {
    // And records nobody as having asked: there is no person at this screen,
    // and the column is a uuid, so an empty string would fail the write.
    const order = await onThePass();

    await api()
      .post(`/public/kitchen/items/${order.items[0].id}/reject`)
      .send({ reason: 'OUT_OF_STOCK' })
      .expect(201);

    const line = await fixture.prisma.orderItem.findUniqueOrThrow({
      where: { id: order.items[0].id },
    });
    expect(line.cancelRequestedAt).not.toBeNull();
    expect(line.cancelRequestedBy).toBeNull();
  });

  it('takes a dish off the menu when the kitchen runs out', async () => {
    await api()
      .patch(`/public/kitchen/dishes/${world.dishId}/availability`)
      .send({ available: false })
      .expect(200);

    const dish = await fixture.prisma.dish.findUniqueOrThrow({
      where: { id: world.dishId },
    });
    expect(dish.isActive).toBe(false);
  });

  it('reads what this station finished', async () => {
    await api().get('/public/kitchen/done').expect(200);
  });

  it('still refuses to let anyone add a station without signing in', async () => {
    // The line between the two controllers: a cook's actions are open, a
    // manager's are not.
    await api().post('/public/kitchen/stations').send({ name: 'Bar' }).expect(404);
    await api().post('/kitchen/stations').send({ name: 'Bar' }).expect(401);
  });

  it('still refuses the authenticated kitchen routes without a token', async () => {
    await api().get('/kitchen/queue').expect(401);
  });
});

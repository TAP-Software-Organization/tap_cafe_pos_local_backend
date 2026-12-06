import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// `/orders/active` is the only order the waiter app ever loads for a table,
/// and it was the one endpoint returning the raw database row: no derived
/// `status`, no `billed`. The app fell back to PENDING for every line, so a
/// dish already sent to the kitchen and a dish the guest refused read the
/// same — "waiting".
describe('the active order a table hands back', () => {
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
  const auth = <T extends request.Test>(req: T): T =>
    req.set('Authorization', `Bearer ${token}`) as T;

  const active = () =>
    auth(server() ? request(server()).get(`/orders/active?tableId=${world.assignedTableId}`) : (null as never));

  async function openOrder(): Promise<string> {
    const res = await auth(request(server()).post('/orders'))
      .send({
        orderType: 'DINE_IN',
        tableId: world.assignedTableId,
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
      })
      .expect(201);
    return res.body.id;
  }

  it('carries the derived status on every line', async () => {
    await openOrder();

    const res = await active().expect(200);

    const item = res.body.order.items[0];
    expect(item.status).toBeDefined();
    expect(item.billed).toBe(true);
  });

  it('says a line is only accepted before its ticket prints', async () => {
    await openOrder();

    const res = await active().expect(200);

    // The kitchen has not started it and may never touch a screen, so the
    // cook's own status stays PENDING — that must not be what a waiter reads.
    expect(res.body.order.items[0].kitchenStatus).toBe('PENDING');
    expect(res.body.order.items[0].status).toBe('ACCEPTED');
  });

  it('says a line is sent once its ticket has printed', async () => {
    const orderId = await openOrder();
    await fixture.prisma.orderItem.updateMany({
      where: { orderId },
      data: { printedAt: new Date() },
    });

    const res = await active().expect(200);

    expect(res.body.order.items[0].status).toBe('SENT');
  });

  it('tells a refused dish apart from a waiting one', async () => {
    const orderId = await openOrder();
    const item = await fixture.prisma.orderItem.findFirstOrThrow({
      where: { orderId },
    });

    await auth(request(server()).post(`/orders/${orderId}/items/${item.id}/cancel-request`))
      .send({ reason: 'GUEST_CHANGED_MIND' })
      .expect(201);

    const res = await active().expect(200);
    // Убранное официантом блюдо снято сразу (6 дек 2026).
    expect(res.body.order.items[0].status).toBe('CANCELLED');
    expect(res.body.order.items[0].billed).toBe(false);
  });

  it('matches the shape the same order has when fetched by id', async () => {
    // Two endpoints for one order that disagree on its fields is how the
    // waiter app and the console came to show different things.
    const orderId = await openOrder();

    const byId = await auth(request(server()).get(`/orders/${orderId}`)).expect(200);
    const byTable = await active().expect(200);

    expect(Object.keys(byTable.body.order.items[0]).sort()).toEqual(
      Object.keys(byId.body.items[0]).sort(),
    );
  });

  it('hands back no order for a table that has none', async () => {
    const res = await active().expect(200);
    expect(res.body.order).toBeNull();
  });

  /// An order can be live and still be waiting for someone here to take it —
  /// which is what every order arriving over sync looks like, and what made
  /// "OPEN" read as "dealt with" on screens that showed the raw status.
  it('says when an order is still waiting to be taken', async () => {
    const orderId = await openOrder();
    await fixture.prisma.orderItem.updateMany({
      where: { orderId },
      data: { lockedAt: null },
    });

    const res = await active().expect(200);

    expect(res.body.order.orderStatus).toBe('OPEN');
    expect(res.body.order.awaitingAcceptance).toBe(true);
  });

  it('says nothing is waiting once the lines have been taken', async () => {
    await openOrder();

    const res = await active().expect(200);

    expect(res.body.order.awaitingAcceptance).toBe(false);
  });

  it('a line the cashier struck off does not keep an order waiting', async () => {
    const orderId = await openOrder();
    await fixture.prisma.orderItem.updateMany({
      where: { orderId },
      data: { lockedAt: null, cancelledAt: new Date() },
    });

    const res = await active().expect(200);

    expect(res.body.order.awaitingAcceptance).toBe(false);
  });

  /// The line already recorded which picture the dish had when it was
  /// ordered, but the column is an id and no screen can turn an id into a
  /// picture. Every till drew a grey plate instead.
  it('hands back the picture each line was ordered with', async () => {
    const image = await fixture.prisma.image.create({
      data: { folderName: 'branch/food', ext: 'webp' },
    });
    await fixture.prisma.dish.update({
      where: { id: world.dishId },
      data: { imageId: image.id },
    });

    await openOrder();
    const res = await active().expect(200);

    expect(res.body.order.items[0].imageUrl).toBe(
      `/images/branch/food/${image.id}.webp`,
    );
    // The row it was built from is not the client's business.
    expect(res.body.order.items[0]).not.toHaveProperty('image');
  });

  /// A dish photographed after the order was taken, or deleted from the menu
  /// entirely, must not change or break the line that was already served.
  it('keeps the picture the line was ordered with, not the menu\'s current one', async () => {
    const ordered = await fixture.prisma.image.create({
      data: { folderName: 'branch/food', ext: 'webp' },
    });
    await fixture.prisma.dish.update({
      where: { id: world.dishId },
      data: { imageId: ordered.id },
    });
    await openOrder();

    const replacement = await fixture.prisma.image.create({
      data: { folderName: 'branch/food', ext: 'png' },
    });
    await fixture.prisma.dish.update({
      where: { id: world.dishId },
      data: { imageId: replacement.id },
    });

    const res = await active().expect(200);

    expect(res.body.order.items[0].imageUrl).toBe(
      `/images/branch/food/${ordered.id}.webp`,
    );
  });

  it('says plainly when a line has no picture at all', async () => {
    await openOrder();
    const res = await active().expect(200);

    expect(res.body.order.items[0].imageUrl).toBeNull();
  });
});

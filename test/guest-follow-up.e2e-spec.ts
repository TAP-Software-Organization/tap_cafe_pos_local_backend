import request from 'supertest';
import { AutoPrintService } from '../src/modules/kitchen/auto-print.service';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// A guest who orders again at a table whose order is already with the kitchen
/// used to send straight to the pass: the items were appended to the live
/// order and auto-printed, with nothing for a waiter to approve. Now the new
/// lines wait for acceptance, and only the new lines — the half the kitchen
/// already has stays sent.
describe('a guest ordering again on an accepted order', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let waiterToken: string;
  let autoPrint: AutoPrintService;

  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    waiterToken = fixture.tokenFor(world.waiterCtx);
    autoPrint = fixture.app.get(AutoPrintService);
  });

  const server = () => fixture.app.getHttpServer();

  const guestOrders = (quantity = 1) =>
    request(server())
      .post('/public/orders')
      .send({
        tableId: world.assignedTableId,
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity }],
      })
      .expect(201);

  const reload = (id: string) =>
    fixture.prisma.order.findUniqueOrThrow({
      where: { id },
      include: { items: { orderBy: { sortOrder: 'asc' } } },
    });

  /// Guest orders, waiter accepts, ticket prints. The state every test below
  /// starts from.
  async function orderWithKitchen(): Promise<string> {
    const created = await guestOrders();
    const orderId = created.body.id as string;

    await request(server())
      .post(`/orders/${orderId}/accept`)
      .set('Authorization', `Bearer ${waiterToken}`)
      .expect(201);
    await autoPrint.flush(orderId);

    const order = await reload(orderId);
    expect(order.orderStatus).toBe('SENT_TO_KITCHEN');
    return orderId;
  }

  it('appends the new dish to the live order rather than opening a second one', async () => {
    const orderId = await orderWithKitchen();

    const second = await guestOrders();

    expect(second.body.id).toBe(orderId);
    expect((await reload(orderId)).items).toHaveLength(2);
  });

  it('leaves the new dish unaccepted', async () => {
    const orderId = await orderWithKitchen();
    await guestOrders();

    const order = await reload(orderId);
    expect(order.items[0].lockedAt).not.toBeNull();
    expect(order.items[1].lockedAt).toBeNull();
  });

  it('does not print the new dish before a waiter accepts it', async () => {
    const orderId = await orderWithKitchen();
    await guestOrders();

    await autoPrint.flush(orderId);

    const order = await reload(orderId);
    expect(order.items[1].printedAt).toBeNull();
  });

  it('keeps the order SENT_TO_KITCHEN — the first half really is sent', async () => {
    const orderId = await orderWithKitchen();
    await guestOrders();

    expect((await reload(orderId)).orderStatus).toBe('SENT_TO_KITCHEN');
  });

  it('prints the new dish once the waiter accepts it', async () => {
    const orderId = await orderWithKitchen();
    const firstPrint = (await reload(orderId)).items[0].printedAt;
    await guestOrders();

    await request(server())
      .post(`/orders/${orderId}/accept-items`)
      .set('Authorization', `Bearer ${waiterToken}`)
      .expect(201);
    await autoPrint.flush(orderId);

    const order = await reload(orderId);
    expect(order.items[1].lockedAt).not.toBeNull();
    expect(order.items[1].printedAt).not.toBeNull();
    // And the first dish was not sent to the kitchen a second time.
    expect(order.items[0].printedAt?.getTime()).toBe(firstPrint?.getTime());
  });

  it('accepts several waiting dishes in one press', async () => {
    const orderId = await orderWithKitchen();
    await guestOrders();
    await guestOrders(2);

    await request(server())
      .post(`/orders/${orderId}/accept-items`)
      .set('Authorization', `Bearer ${waiterToken}`)
      .expect(201);

    const order = await reload(orderId);
    expect(order.items).toHaveLength(3);
    expect(order.items.every((item) => item.lockedAt !== null)).toBe(true);
  });

  it('refuses when there is nothing waiting', async () => {
    const orderId = await orderWithKitchen();

    await request(server())
      .post(`/orders/${orderId}/accept-items`)
      .set('Authorization', `Bearer ${waiterToken}`)
      .expect(400);
  });

  it('a dish the waiter adds themselves goes straight to the kitchen', async () => {
    // Staff are the ones who would otherwise confirm it, so asking them to
    // confirm their own tap would be a step for nothing.
    const orderId = await orderWithKitchen();

    await request(server())
      .post(`/orders/${orderId}/items`)
      .set('Authorization', `Bearer ${waiterToken}`)
      .send({ itemType: 'DISH', dishId: world.dishId, quantity: 1 })
      .expect(201);

    const order = await reload(orderId);
    expect(order.items[1].lockedAt).not.toBeNull();

    await autoPrint.flush(orderId);
    expect((await reload(orderId)).items[1].printedAt).not.toBeNull();
  });

  it('the sweep does not keep re-picking an order with items still waiting', async () => {
    // The stranded-ticket sweep looks for unprinted items. Without the
    // acceptance clause it would find the guest's dish every two minutes and
    // try to print it forever.
    const orderId = await orderWithKitchen();
    await guestOrders();

    const stranded = await fixture.prisma.order.findMany({
      where: {
        orderStatus: { in: ['OPEN', 'SENT_TO_KITCHEN', 'COOKING', 'READY'] },
        items: { some: { printedAt: null, lockedAt: { not: null } } },
      },
      select: { id: true },
    });

    expect(stranded.map((o) => o.id)).not.toContain(orderId);
  });

  it('a brand-new guest order still needs the whole order accepted', async () => {
    // The follow-up rule must not have quietly replaced the first-order rule.
    const created = await guestOrders();
    const orderId = created.body.id as string;

    await autoPrint.flush(orderId);
    let order = await reload(orderId);
    expect(order.orderStatus).toBe('PENDING');
    expect(order.items[0].printedAt).toBeNull();

    await request(server())
      .post(`/orders/${orderId}/accept`)
      .set('Authorization', `Bearer ${waiterToken}`)
      .expect(201);
    await autoPrint.flush(orderId);

    order = await reload(orderId);
    expect(order.orderStatus).toBe('SENT_TO_KITCHEN');
    expect(order.items[0].printedAt).not.toBeNull();
  });

  it('a cashier can accept the waiting items too', async () => {
    // The console shows the same button; the guard only narrows waiters to
    // their own tables, and a cashier is not a waiter.
    const orderId = await orderWithKitchen();
    await guestOrders();

    await request(server())
      .post(`/orders/${orderId}/accept-items`)
      .set('Authorization', `Bearer ${fixture.tokenFor(world.cashierCtx)}`)
      .expect(201);

    const order = await reload(orderId);
    expect(order.items.every((item) => item.lockedAt !== null)).toBe(true);
  });

  it('a waiter cannot accept items at a table that is not theirs', async () => {
    const created = await request(server())
      .post('/public/orders')
      .send({
        tableId: world.otherTableId,
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
      })
      .expect(201);
    const orderId = created.body.id as string;

    await request(server())
      .post(`/orders/${orderId}/accept-items`)
      .set('Authorization', `Bearer ${waiterToken}`)
      .expect(403);
  });
});

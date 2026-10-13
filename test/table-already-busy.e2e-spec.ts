import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// A table holds one active order (`orders_one_active_per_table`), and a
/// PENDING one does not count towards it. So the clash only appears at the
/// moment a second order stops being PENDING — which is exactly when a
/// waiter presses "send to the kitchen".
///
/// It used to come back as a 500. A waiter standing at the table was told
/// "internal server error" for an ordinary situation, pressed again, and got
/// it again. Seen for real on 13 Oct: order #24 had sat READY on table 2
/// since the 9th, and nothing on that table could be sent.
describe('sending an order on a table that already has one open', () => {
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

  const accept = (orderId: string) =>
    request(server())
      .post(`/orders/${orderId}/accept`)
      .set('Authorization', `Bearer ${waiterToken}`);

  /// A second PENDING order on a table that already has a live one.
  ///
  /// Built directly, because no path still open to a caller produces it: the
  /// guest route appends to the table's live order, and the till's route
  /// merges on the unique violation. The state is real all the same — on
  /// 13 Oct table 2 carried a READY #24 and two PENDING orders behind it,
  /// left by an older version of those routes. This is about what `accept`
  /// does when it meets that, not about how it got there.
  async function secondPendingOrderOnTable(sibling: string) {
    const from = await fixture.prisma.order.findUniqueOrThrow({
      where: { id: sibling },
    });
    return fixture.prisma.order.create({
      data: {
        tenantId: from.tenantId,
        branchId: from.branchId,
        shiftId: from.shiftId,
        tableId: from.tableId,
        orderNumber: from.orderNumber + 100,
        orderType: from.orderType,
        orderStatus: 'PENDING',
        items: {
          create: {
            itemType: 'DISH',
            dishId: world.dishId,
            nameSnapshot: 'Kebab',
            priceSnapshot: 10,
            quantity: 1,
            unitPrice: 10,
            totalPrice: 10,
          },
        },
      },
    });
  }

  it('refuses with the number of the order holding the table', async () => {
    const first = await guestOrders();
    await accept(first.body.id as string).expect(201);
    const second = await secondPendingOrderOnTable(first.body.id as string);

    const res = await accept(second.id).expect(409);

    const held = await fixture.prisma.order.findUniqueOrThrow({
      where: { id: first.body.id as string },
    });
    expect(res.body.message).toContain(`#${held.orderNumber}`);
    expect(res.body.message).toMatch(/still open on this table/i);
  });

  it('leaves the refused order alone, so it can be sent once the table frees', async () => {
    const first = await guestOrders();
    await accept(first.body.id as string).expect(201);
    const secondRow = await secondPendingOrderOnTable(first.body.id as string);
    const second = { body: { id: secondRow.id } };
    await accept(second.body.id).expect(409);

    // Still PENDING, and its lines still unlocked: nothing was half-done.
    const stuck = await fixture.prisma.order.findUniqueOrThrow({
      where: { id: second.body.id as string },
      include: { items: true },
    });
    expect(stuck.orderStatus).toBe('PENDING');
    expect(stuck.items.every((i) => i.lockedAt === null)).toBe(true);

    // Close the one holding the table, and the refused one goes through.
    await fixture.prisma.order.update({
      where: { id: first.body.id as string },
      data: { orderStatus: 'CLOSED', closedAt: new Date() },
    });

    await accept(second.body.id as string).expect(201);
  });

  it('still accepts the first order on a free table', async () => {
    const only = await guestOrders();

    await accept(only.body.id as string).expect(201);
  });
});

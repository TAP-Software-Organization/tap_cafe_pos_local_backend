import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// Handing the food over, which until now nobody could record.
///
/// The only thing that happened after READY was payment, so a ready ticket
/// sat on the kitchen's pass until somebody took the money — and the pickup
/// column never emptied on purpose. Being handed your food and paying for it
/// are different events, often an hour apart.
describe('marking an order handed over', () => {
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

  const openOrder = async (orderType = 'DINE_IN') => {
    const res = await request(server())
      .post('/orders')
      .set('Authorization', `Bearer ${token}`)
      .send({
        orderType,
        ...(orderType === 'DINE_IN' ? { tableId: world.assignedTableId } : {}),
        ...(orderType === 'DELIVERY' ? { deliveryAddress: 'Somewhere 1' } : {}),
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
      })
      .expect(201);
    return res.body.id as string;
  };

  const markServed = (orderId: string) =>
    request(server())
      .post(`/orders/${orderId}/served`)
      .set('Authorization', `Bearer ${token}`);

  const reload = (id: string) =>
    fixture.prisma.order.findUniqueOrThrow({ where: { id } });

  const kitchenQueue = async () => {
    const res = await request(server())
      .get('/kitchen/queue')
      .set('Authorization', `Bearer ${fixture.tokenFor(world.kitchenCtx)}`)
      .expect(200);
    return res.body as { id: string }[];
  };

  it('records that the guest got their food', async () => {
    const orderId = await openOrder();

    await markServed(orderId).expect(201);

    const order = await reload(orderId);
    expect(order.orderStatus).toBe('SERVED');
    expect(order.servedAt).not.toBeNull();
  });

  it('clears the ticket from the kitchen pass, unpaid', async () => {
    // The whole point of the card. Nothing sweeps the column by hand: it
    // lists orders the kitchen still owes, and a served one is not one.
    const orderId = await openOrder();
    // A new order is not on the pass until it is sent there.
    await request(server())
      .post(`/orders/${orderId}/send-to-kitchen`)
      .set('Authorization', `Bearer ${token}`)
      .expect(201);
    expect((await kitchenQueue()).some((o) => o.id === orderId)).toBe(true);

    await markServed(orderId).expect(201);

    expect((await kitchenQueue()).some((o) => o.id === orderId)).toBe(false);
    // And still owing money — that is the state this card creates.
    expect((await reload(orderId)).paidAt).toBeNull();
  });

  it('keeps the first time when two people press it', async () => {
    // A waiter and a cashier with a device each. The second press is not an
    // error, and the guest got their food when the first one said so.
    const orderId = await openOrder();
    await markServed(orderId).expect(201);
    const first = (await reload(orderId)).servedAt;

    await markServed(orderId).expect(201);

    expect((await reload(orderId)).servedAt).toEqual(first);
  });

  it('does not wait for the kitchen screen to say ready', async () => {
    // A cafe that does not use the kitchen screen never reaches READY, and
    // its staff would otherwise be unable to record something they have
    // plainly just done.
    const orderId = await openOrder();
    expect((await reload(orderId)).orderStatus).not.toBe('READY');

    await markServed(orderId).expect(201);
  });

  /// Takeaway at the counter: the money comes first, the bag later.
  const payInFull = async (orderId: string) => {
    await request(server())
      .post(`/orders/${orderId}/bill`)
      .set('Authorization', `Bearer ${token}`)
      .expect(201);
    const { total } = await reload(orderId);
    await request(server())
      .post(`/orders/${orderId}/payments`)
      .set('Authorization', `Bearer ${token}`)
      .send({ type: 'CASH', amount: Number(total) })
      .expect(201);
  };

  it('records the handover of a takeaway already paid for', async () => {
    // The usual counter sequence, and the one that made a plain status check
    // useless: paying closes the order while the food is still being packed,
    // so the bag always goes over the counter after CLOSED.
    const orderId = await openOrder('TAKEAWAY');
    await payInFull(orderId);
    expect((await reload(orderId)).orderStatus).toBe('CLOSED');

    await markServed(orderId).expect(201);

    const handed = await reload(orderId);
    expect(handed.servedAt).toBeInstanceOf(Date);
    // Still CLOSED: the bill is paid, and that is the more important thing for
    // the one status field to say.
    expect(handed.orderStatus).toBe('CLOSED');
  });

  it('keeps the handover time on a paid order pressed twice', async () => {
    const orderId = await openOrder('TAKEAWAY');
    await payInFull(orderId);
    await markServed(orderId).expect(201);
    const first = (await reload(orderId)).servedAt;

    await markServed(orderId).expect(201);

    expect((await reload(orderId)).servedAt).toEqual(first);
  });

  it('refuses an order nobody has accepted yet', async () => {
    const orderId = await openOrder();
    await fixture.prisma.order.update({
      where: { id: orderId },
      data: { orderStatus: 'PENDING' },
    });

    await markServed(orderId).expect(400);
  });

  it('refuses an order that is already over', async () => {
    const orderId = await openOrder();
    await fixture.prisma.order.update({
      where: { id: orderId },
      data: { orderStatus: 'CANCELLED' },
    });

    await markServed(orderId).expect(400);
  });

  it('leaves a delivery to the courier', async () => {
    // Nobody in this building hands that over, and the remote sets it from
    // the courier's own app.
    const orderId = await openOrder('DELIVERY');

    const res = await markServed(orderId).expect(400);
    expect(res.body.message).toContain('courier');
  });

  it('is refused to someone with no right to take orders', async () => {
    const orderId = await openOrder();

    await request(server())
      .post(`/orders/${orderId}/served`)
      .set('Authorization', `Bearer ${fixture.tokenFor(world.kitchenCtx)}`)
      .expect(403);
  });
});

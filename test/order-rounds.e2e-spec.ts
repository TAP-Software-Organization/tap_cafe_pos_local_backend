import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// A guest orders a burger and a mojito, eats, then orders cake and tea.
///
/// That is two trips to the table, and every screen that lists the order shows
/// them as two groups: the waiter carries them separately, and a bill is split
/// along them more often than along anything else. Everything submitted
/// together shares a round number; a later submission gets the next one.
describe('rounds', () => {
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

  const rounds = async (orderId: string) => {
    const items = await fixture.prisma.orderItem.findMany({
      where: { orderId },
      orderBy: { sortOrder: 'asc' },
      select: { roundNumber: true, nameSnapshot: true },
    });
    return items.map((i) => i.roundNumber);
  };

  const guestOrders = (quantity = 1) =>
    request(server())
      .post('/public/orders')
      .send({
        tableId: world.assignedTableId,
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity }],
      });

  async function staffOrder(items: number): Promise<string> {
    const res = await request(server())
      .post('/orders')
      .set('Authorization', `Bearer ${token}`)
      .send({
        orderType: 'DINE_IN',
        tableId: world.assignedTableId,
        items: Array.from({ length: items }, () => ({
          itemType: 'DISH',
          dishId: world.dishId,
          quantity: 1,
        })),
      })
      .expect(201);
    return res.body.id as string;
  }

  it('everything ordered at once is one round', async () => {
    // A waiter putting three dishes on the ticket made one trip, not three.
    const id = await staffOrder(3);

    expect(await rounds(id)).toEqual([1, 1, 1]);
  });

  /// The console has no "add to this order" button. A cashier picks the
  /// table, fills the basket and sends it — the same way they did the first
  /// time. When the table already has an order open, the create collides
  /// with the one-active-order-per-table constraint, and that was being read
  /// as two tills racing: the existing order came back and the basket that
  /// had just been sent was dropped on the floor, quietly, with a 201.
  it('a second basket sent to the same table is added, not swallowed', async () => {
    const id = await staffOrder(1);

    const again = await request(server())
      .post('/orders')
      .set('Authorization', `Bearer ${token}`)
      .send({
        orderType: 'DINE_IN',
        tableId: world.assignedTableId,
        items: [{ itemType: 'DISH', dishId: world.altDishId, quantity: 2 }],
      })
      .expect(201);

    // The table's one order, carrying both trips.
    expect(again.body.id).toBe(id);
    expect(await rounds(id)).toEqual([1, 2]);

    const names = await fixture.prisma.orderItem.findMany({
      where: { orderId: id },
      orderBy: { sortOrder: 'asc' },
      select: { nameSnapshot: true, quantity: true },
    });
    expect(names).toHaveLength(2);
    expect(names[1].quantity).toBe(2);
  });

  it('a later dish starts a new round', async () => {
    const id = await staffOrder(1);

    await request(server())
      .post(`/orders/${id}/items`)
      .set('Authorization', `Bearer ${token}`)
      .send({ itemType: 'DISH', dishId: world.dishId, quantity: 1 })
      .expect(201);

    expect(await rounds(id)).toEqual([1, 2]);
  });

  it('several dishes added together share the new round', async () => {
    const id = await staffOrder(1);

    await request(server())
      .post(`/orders/${id}/items/batch`)
      .set('Authorization', `Bearer ${token}`)
      .send({
        items: [
          { itemType: 'DISH', dishId: world.dishId, quantity: 1 },
          { itemType: 'DISH', dishId: world.altDishId, quantity: 1 },
        ],
      })
      .expect(201);

    expect(await rounds(id)).toEqual([1, 2, 2]);
  });

  it('the guest ordering again from the tablet starts their own round', async () => {
    const first = await guestOrders().expect(201);
    const id = first.body.id as string;

    await guestOrders().expect(201);

    expect(await rounds(id)).toEqual([1, 2]);
  });

  it('rounds keep counting up across three trips', async () => {
    const first = await guestOrders().expect(201);
    const id = first.body.id as string;
    await guestOrders().expect(201);
    await guestOrders().expect(201);

    expect(await rounds(id)).toEqual([1, 2, 3]);
  });

  it('the round is on the order as the apps read it', async () => {
    const id = await staffOrder(1);
    await request(server())
      .post(`/orders/${id}/items`)
      .set('Authorization', `Bearer ${token}`)
      .send({ itemType: 'DISH', dishId: world.dishId, quantity: 1 })
      .expect(201);

    const res = await request(server())
      .get(`/orders/${id}`)
      .set('Authorization', `Bearer ${token}`)
      .expect(200);

    const numbers = (res.body.items as Record<string, unknown>[]).map(
      (i) => i.roundNumber,
    );
    expect(numbers).toEqual([1, 2]);
  });

  it('the lines keep the order they were taken in', async () => {
    // Rows in a table have no order of their own. Without one of their own
    // the second round could come back above the first — and the groups on
    // screen would shuffle between two refreshes of the same order.
    const id = await staffOrder(2);
    await request(server())
      .post(`/orders/${id}/items`)
      .set('Authorization', `Bearer ${token}`)
      .send({ itemType: 'DISH', dishId: world.altDishId, quantity: 1 })
      .expect(201);

    const read = async () => {
      const res = await request(server())
        .get(`/orders/${id}`)
        .set('Authorization', `Bearer ${token}`)
        .expect(200);
      return (res.body.items as Record<string, unknown>[]).map((i) => i.id);
    };

    const first = await read();
    expect(await read()).toEqual(first);
    expect(await rounds(id)).toEqual([1, 1, 2]);
  });

  it('a fresh order always starts at one', async () => {
    const id = await staffOrder(1);
    expect(await rounds(id)).toEqual([1]);
  });
});

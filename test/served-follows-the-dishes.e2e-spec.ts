import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// An order is served when its dishes have been.
///
/// A waiter used to carry the last plate over, tick it off, and then press a
/// second button to say the order itself was served — the same fact twice,
/// and the second half got forgotten. Worse, a served order took no new
/// dishes at all: the table that has had everything is exactly the table
/// that orders coffee.
describe('an order follows its dishes into service', () => {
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
  const auth = <T extends request.Test>(r: T) =>
    r.set('Authorization', `Bearer ${token}`);

  const openOrder = async (dishes = 2) => {
    const res = await auth(request(server()).post('/orders'))
      .send({
        orderType: 'DINE_IN',
        tableId: world.assignedTableId,
        items: [
          { itemType: 'DISH', dishId: world.dishId, quantity: 1 },
          if_second(dishes),
        ].filter(Boolean),
      })
      .expect(201);
    return res.body as { id: string; items: { id: string }[] };
  };

  function if_second(dishes: number) {
    return dishes > 1
      ? { itemType: 'DISH', dishId: world.altDishId, quantity: 1 }
      : null;
  }

  const serve = (orderId: string, itemId: string, served = true) =>
    auth(request(server()).patch(`/orders/${orderId}/items/${itemId}/served`))
      .send({ served })
      .expect(200);

  const reload = (id: string) =>
    fixture.prisma.order.findUniqueOrThrow({ where: { id } });

  it('stays unserved while one dish is still to come', async () => {
    const order = await openOrder();

    await serve(order.id, order.items[0].id);

    const after = await reload(order.id);
    expect(after.orderStatus).not.toBe('SERVED');
    expect(after.servedAt).toBeNull();
  });

  it('is served once the last dish has been carried over', async () => {
    const order = await openOrder();

    for (const item of order.items) await serve(order.id, item.id);

    const after = await reload(order.id);
    expect(after.orderStatus).toBe('SERVED');
    expect(after.servedAt).not.toBeNull();
  });

  it('comes back out of service when a dish is taken back', async () => {
    const order = await openOrder();
    for (const item of order.items) await serve(order.id, item.id);

    await serve(order.id, order.items[0].id, false);

    const after = await reload(order.id);
    expect(after.orderStatus).not.toBe('SERVED');
    expect(after.servedAt).toBeNull();
  });

  describe('and then the table orders again', () => {
    const servedOrder = async () => {
      const order = await openOrder();
      for (const item of order.items) await serve(order.id, item.id);
      expect((await reload(order.id)).orderStatus).toBe('SERVED');
      return order;
    };

    it('takes the dish a waiter adds', async () => {
      const order = await servedOrder();

      await auth(request(server()).post(`/orders/${order.id}/items`))
        .send({ itemType: 'DISH', dishId: world.altDishId, quantity: 1 })
        .expect(201);

      const after = await reload(order.id);
      expect(after.orderStatus).not.toBe('SERVED');
      expect(after.servedAt).toBeNull();
    });

    it('takes the dish a guest sends from the tablet, and lets it be accepted', async () => {
      const order = await servedOrder();

      await request(server())
        .post('/public/orders')
        .send({
          tableId: world.assignedTableId,
          items: [{ itemType: 'DISH', dishId: world.altDishId, quantity: 1 }],
        })
        .expect(201);

      // The order the guest's dish landed on is this one — one live order
      // per table — and the waiter has to be able to answer it.
      await auth(
        request(server()).post(`/orders/${order.id}/accept-items`),
      ).expect(201);

      const after = await reload(order.id);
      expect(after.orderStatus).not.toBe('SERVED');
    });

    it('is served again once the new dish goes over too', async () => {
      const order = await servedOrder();
      const added = await auth(
        request(server()).post(`/orders/${order.id}/items`),
      )
        .send({ itemType: 'DISH', dishId: world.altDishId, quantity: 1 })
        .expect(201);

      const items = (added.body as { items: { id: string }[] }).items;
      for (const item of items) await serve(order.id, item.id);

      expect((await reload(order.id)).orderStatus).toBe('SERVED');
    });
  });
});

import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// The rules that decide who may touch an order. They were added one at a time
/// in response to real gaps — a waiter opening an order on someone else's
/// table, a waiter quietly editing what a guest ordered — and each was only
/// ever checked by hand.
describe('order permissions', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let waiterToken: string;
  let cashierToken: string;

  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    waiterToken = fixture.tokenFor(world.waiterCtx);
    cashierToken = fixture.tokenFor(world.cashierCtx);
  });

  const dishItem = (quantity = 1) => ({
    itemType: 'DISH',
    dishId: world.dishId,
    quantity,
  });

  const createOrder = (token: string, tableId: string) =>
    request(fixture.app.getHttpServer())
      .post('/orders')
      .set('Authorization', `Bearer ${token}`)
      .send({ orderType: 'DINE_IN', tableId, items: [dishItem()] });

  describe('opening an order', () => {
    it('lets a waiter open one on a table they are assigned to', async () => {
      const res = await createOrder(waiterToken, world.assignedTableId);

      expect(res.status).toBe(201);
      expect(res.body.orderStatus).toBe('OPEN');
      expect(res.body.items).toHaveLength(1);
    });

    it("refuses a waiter on someone else's table", async () => {
      const res = await createOrder(waiterToken, world.otherTableId);

      expect(res.status).toBe(403);
      expect(res.body.message).toMatch(/not assigned/i);
    });

    it('lets a cashier open one on any table', async () => {
      const res = await createOrder(cashierToken, world.otherTableId);

      expect(res.status).toBe(201);
    });

    it('refuses an order with nothing on it', async () => {
      // An order exists because something was ordered; an empty one used to be
      // possible and showed up as an occupied table with no reason.
      const res = await request(fixture.app.getHttpServer())
        .post('/orders')
        .set('Authorization', `Bearer ${waiterToken}`)
        .send({ orderType: 'DINE_IN', tableId: world.assignedTableId, items: [] });

      expect(res.status).toBe(400);
    });

    it('does not apply the table rule to takeaway, which has no table', async () => {
      const res = await request(fixture.app.getHttpServer())
        .post('/orders')
        .set('Authorization', `Bearer ${waiterToken}`)
        .send({ orderType: 'TAKEAWAY', items: [dishItem()] });

      expect(res.status).toBe(201);
    });
  });

  describe('changing what is on an order', () => {
    let orderId: string;
    let itemId: string;

    beforeEach(async () => {
      const created = await createOrder(waiterToken, world.assignedTableId);
      orderId = created.body.id;
      itemId = created.body.items[0].id;
    });

    it('lets a waiter add more', async () => {
      const res = await request(fixture.app.getHttpServer())
        .post(`/orders/${orderId}/items`)
        .set('Authorization', `Bearer ${waiterToken}`)
        .send(dishItem());

      expect(res.status).toBe(201);
      expect(res.body.items).toHaveLength(2);
    });

    it('lets a waiter fix the order while it is still being taken', async () => {
      // A guest saying "make that two" before the order is accepted is
      // ordinary service, not tampering.
      const pending = await fixture.prisma.order.update({
        where: { id: orderId },
        data: { orderStatus: 'PENDING' },
      });
      expect(pending.orderStatus).toBe('PENDING');

      const res = await request(fixture.app.getHttpServer())
        .patch(`/orders/${orderId}/items/${itemId}`)
        .set('Authorization', `Bearer ${waiterToken}`)
        .send({ quantity: 4 });

      expect(res.status).toBe(200);
      expect(res.body.items[0].quantity).toBe(4);
    });

    it('refuses a waiter changing an item once the order is accepted', async () => {
      const res = await request(fixture.app.getHttpServer())
        .patch(`/orders/${orderId}/items/${itemId}`)
        .set('Authorization', `Bearer ${waiterToken}`)
        .send({ quantity: 5 });

      expect(res.status).toBe(403);
      expect(res.body.message).toMatch(/until they accept it/i);
    });

    it('refuses a waiter removing an item', async () => {
      const res = await request(fixture.app.getHttpServer())
        .delete(`/orders/${orderId}/items/${itemId}`)
        .set('Authorization', `Bearer ${waiterToken}`);

      expect(res.status).toBe(403);
    });

    it('lets a cashier fix a genuine mistake', async () => {
      const res = await request(fixture.app.getHttpServer())
        .patch(`/orders/${orderId}/items/${itemId}`)
        .set('Authorization', `Bearer ${cashierToken}`)
        .send({ quantity: 5 });

      expect(res.status).toBe(200);
      expect(res.body.items[0].quantity).toBe(5);
    });
  });

  describe('one active order per table', () => {
    it('returns the existing order instead of opening a second', async () => {
      const first = await createOrder(waiterToken, world.assignedTableId);
      const second = await createOrder(waiterToken, world.assignedTableId);

      expect(second.status).toBe(201);
      expect(second.body.id).toBe(first.body.id);
    });
  });
});

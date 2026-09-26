import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// A shift is the till's day: it holds the cash that was counted in and out,
/// and it owns the order numbering, so a report for one day can find that day's
/// money. The traps are the ones that lose money quietly — a second shift open
/// alongside the first, or a shift closed over orders nobody has paid for.
describe('the till day', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let token: string;
  let cookToken: string;

  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    token = fixture.tokenFor(world.cashierCtx);
    cookToken = fixture.tokenFor(world.kitchenCtx);
  });

  const server = () => fixture.app.getHttpServer();

  const current = () =>
    request(server()).get('/shifts/current').set('Authorization', `Bearer ${token}`);

  const close = (body: Record<string, unknown> = { closingCash: 500 }) =>
    request(server()).post('/shifts/close').set('Authorization', `Bearer ${token}`).send(body);

  const open = (body: Record<string, unknown> = { openingCash: 100 }) =>
    request(server()).post('/shifts/open').set('Authorization', `Bearer ${token}`).send(body);

  async function openOrder(): Promise<{ id: string; total: number; orderNumber: number }> {
    const res = await request(server())
      .post('/orders')
      .set('Authorization', `Bearer ${token}`)
      .send({
        orderType: 'DINE_IN',
        tableId: world.assignedTableId,
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
      })
      .expect(201);
    return { id: res.body.id, total: Number(res.body.total), orderNumber: res.body.orderNumber };
  }

  const payFor = (order: { id: string; total: number }) =>
    request(server())
      .post(`/orders/${order.id}/payments`)
      .set('Authorization', `Bearer ${token}`)
      .send({ type: 'CASH', amount: order.total })
      .expect(201);

  it('hands back the shift that is open', async () => {
    const res = await current().expect(200);

    expect(res.body.id).toBe(world.shiftId);
    expect(res.body.status).toBe('OPEN');
  });

  describe('opening', () => {
    it('refuses a second shift while one is already open', async () => {
      // Two open shifts split one day's money in half and neither report is
      // right. The service also has a unique index behind this check.
      const res = await open().expect(409);

      expect(String(res.body.message)).toMatch(/already open/i);
    });

    it('opens one once the previous is closed, and records the float', async () => {
      await close().expect(201);

      const res = await open({ openingCash: 250 }).expect(201);

      expect(res.body.status).toBe('OPEN');
      expect(Number(res.body.openingCash)).toBe(250);
      expect(res.body.id).not.toBe(world.shiftId);
    });

    it('refuses a float that is not a number', async () => {
      await close().expect(201);

      await open({ openingCash: 'a lot' }).expect(400);
    });

    it('is refused for a role without shifts.open', async () => {
      await close().expect(201);

      await request(server())
        .post('/shifts/open')
        .set('Authorization', `Bearer ${cookToken}`)
        .send({ openingCash: 100 })
        .expect(403);
    });
  });

  describe('closing', () => {
    it('records who closed it, when, the cash counted and the note', async () => {
      const res = await close({ closingCash: 742.5, notes: 'Kassa 20 manat kem' }).expect(201);

      expect(res.body.status).toBe('CLOSED');
      expect(res.body.closedBy).toBe(world.cashierCtx.userId);
      expect(res.body.closedAt).not.toBeNull();
      expect(Number(res.body.closingCash)).toBe(742.5);
      expect(res.body.notes).toBe('Kassa 20 manat kem');
    });

    it('leaves nothing open behind it', async () => {
      await close().expect(201);

      const res = await current().expect(200);
      expect(res.body).toEqual({});
    });

    it('refuses when there is nothing open to close', async () => {
      await close().expect(201);

      const res = await close().expect(404);
      expect(String(res.body.message)).toMatch(/no open shift/i);
    });

    it('refuses while an order in it is still going, and stays open', async () => {
      // Closing over a live order would strand it in a shift whose money has
      // already been counted — the till would never balance again.
      await openOrder();

      const res = await close().expect(400);
      expect(String(res.body.message)).toMatch(/still open/i);

      const still = await current().expect(200);
      expect(still.body.id).toBe(world.shiftId);
      expect(still.body.status).toBe('OPEN');
    });

    it('closes once that order is paid for', async () => {
      const order = await openOrder();
      await payFor(order);

      await close().expect(201);
    });

    it('closes over a cancelled order, which owes nothing', async () => {
      const order = await openOrder();
      await request(server())
        .post(`/orders/${order.id}/cancel`)
        .set('Authorization', `Bearer ${token}`)
        .send({ reason: 'Myhman gitdi' })
        .expect(201);

      await close().expect(201);
    });

    it('is refused for a role without shifts.close', async () => {
      await request(server())
        .post('/shifts/close')
        .set('Authorization', `Bearer ${cookToken}`)
        .send({ closingCash: 100 })
        .expect(403);
    });
  });

  describe('the order numbering it owns', () => {
    it('numbers orders in sequence within the shift', async () => {
      const first = await openOrder();
      await payFor(first);
      const second = await openOrder();

      expect(second.orderNumber).toBe(first.orderNumber + 1);
    });

    it('starts again from one in the next shift', async () => {
      // The counter lives on the shift, which is what lets a report for one
      // till day find that day's orders by number.
      const first = await openOrder();
      await payFor(first);
      await close().expect(201);
      await open().expect(201);

      const afterwards = await openOrder();

      expect(afterwards.orderNumber).toBe(1);
    });
  });
});

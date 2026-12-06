import request from 'supertest';
import { AutoPrintService } from '../src/modules/kitchen/auto-print.service';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// Refusing a dish used to mean deleting the row — and only while the order
/// was still PENDING or OPEN, which an auto-printed order stops being within
/// the minute. Now a refusal is recorded, the kitchen is told, and a cashier
/// decides whether the guest still pays.
describe('a guest refusing a dish', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let waiterToken: string;
  let cashierToken: string;
  let autoPrint: AutoPrintService;

  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    waiterToken = fixture.tokenFor(world.waiterCtx);
    cashierToken = fixture.tokenFor(world.cashierCtx);
    autoPrint = fixture.app.get(AutoPrintService);
  });

  const server = () => fixture.app.getHttpServer();

  /// An order with two lines, accepted and sent to the kitchen — the state a
  /// refusal actually happens in.
  async function orderWithKitchen(): Promise<{ id: string; items: string[] }> {
    const created = await request(server())
      .post('/public/orders')
      .send({
        tableId: world.assignedTableId,
        items: [
          { itemType: 'DISH', dishId: world.dishId, quantity: 1 },
          { itemType: 'DISH', dishId: world.dishId, quantity: 2 },
        ],
      })
      .expect(201);

    const id = created.body.id as string;
    await request(server())
      .post(`/orders/${id}/accept`)
      .set('Authorization', `Bearer ${waiterToken}`)
      .expect(201);
    await autoPrint.flush(id);

    const order = await fixture.prisma.order.findUniqueOrThrow({
      where: { id },
      include: { items: { orderBy: { sortOrder: 'asc' } } },
    });
    expect(order.orderStatus).toBe('SENT_TO_KITCHEN');
    return { id, items: order.items.map((i) => i.id) };
  }

  const reload = (id: string) =>
    fixture.prisma.order.findUniqueOrThrow({
      where: { id },
      include: { items: { orderBy: { sortOrder: 'asc' } } },
    });

  const requestCancel = (orderId: string, itemId: string, body = {}) =>
    request(server())
      .post(`/orders/${orderId}/items/${itemId}/cancel-request`)
      .set('Authorization', `Bearer ${waiterToken}`)
      .send({ reason: 'GUEST_CHANGED_MIND', ...body });

  const settle = (orderId: string, itemId: string, chargeGuest: boolean) =>
    request(server())
      .post(`/orders/${orderId}/items/${itemId}/cancel`)
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ chargeGuest });

  describe('the waiter asks', () => {
    it('works after the order reached the kitchen', async () => {
      // The old remove endpoint refused outright at this point.
      const { id, items } = await orderWithKitchen();
      await requestCancel(id, items[0]).expect(201);
    });

    it('records the reason and the note', async () => {
      const { id, items } = await orderWithKitchen();
      await requestCancel(id, items[0], {
        reason: 'TOO_SLOW',
        note: 'Waited 40 minutes',
      }).expect(201);

      const item = (await reload(id)).items[0];
      expect(item.cancelReason).toBe('TOO_SLOW');
      expect(item.cancelNote).toBe('Waited 40 minutes');
      expect(item.cancelRequestedBy).toBe(world.waiterCtx.userId);
    });

    // Правка Lounge Bar (6 дек 2026): убранное официантом блюдо сразу
    // уходит со счёта и из итога, без решения кассира.
    it('takes the line off the bill and the total at once', async () => {
      const { id, items } = await orderWithKitchen();
      const before = await reload(id);
      const lineTotal = Number(before.items[0].totalPrice);

      await requestCancel(id, items[0]).expect(201);

      const after = await reload(id);
      expect(after.items[0].cancelledAt).not.toBeNull();
      expect(after.items[0].cancelledBy).toBe(world.waiterCtx.userId);
      expect(after.items[0].chargeGuest).toBe(false);
      expect(Number(after.subtotal)).toBeCloseTo(Number(before.subtotal) - lineTotal, 2);
      expect(Number(after.total)).toBeLessThan(Number(before.total));
    });

    it('refuses an unknown reason', async () => {
      const { id, items } = await orderWithKitchen();
      await requestCancel(id, items[0], { reason: 'BECAUSE' }).expect(400);
    });

    it('cannot be asked twice for the same line', async () => {
      const { id, items } = await orderWithKitchen();
      await requestCancel(id, items[0]).expect(201);
      await requestCancel(id, items[0]).expect(400);
    });

    it('the bill the guest is shown leaves the line out', async () => {
      const { id, items } = await orderWithKitchen();
      await requestCancel(id, items[0]).expect(201);

      const res = await request(server())
        .get(`/orders/${id}`)
        .set('Authorization', `Bearer ${cashierToken}`)
        .expect(200);
      const line = res.body.items.find((i: { id: string }) => i.id === items[0]);
      expect(line.billed).toBe(false);
      expect(line.status).toBe('CANCELLED');
    });

    it('a waiter cannot touch a table that is not theirs', async () => {
      const created = await request(server())
        .post('/public/orders')
        .send({
          tableId: world.otherTableId,
          items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
        })
        .expect(201);
      const order = await reload(created.body.id as string);

      await requestCancel(order.id, order.items[0].id).expect(403);
    });
  });

  describe('the cashier settles', () => {
    it('writing it off takes the line off the bill', async () => {
      const { id, items } = await orderWithKitchen();
      const before = await reload(id);
      const lineTotal = Number(before.items[0].totalPrice);

      await requestCancel(id, items[0]).expect(201);
      await settle(id, items[0], false).expect(201);

      const after = await reload(id);
      expect(Number(after.subtotal)).toBeCloseTo(
        Number(before.subtotal) - lineTotal,
        2,
      );
    });

    it('charging for it puts the line back on the bill', async () => {
      // «Всё равно взять» за приготовленное — явное действие кассира.
      const { id, items } = await orderWithKitchen();
      const before = await reload(id);

      await requestCancel(id, items[0]).expect(201);
      await settle(id, items[0], true).expect(201);

      const after = await reload(id);
      expect(Number(after.subtotal)).toBeCloseTo(Number(before.subtotal), 2);
      expect(after.items[0].chargeGuest).toBe(true);
    });

    it('keeps the row, with who decided and when', async () => {
      const { id, items } = await orderWithKitchen();
      await requestCancel(id, items[0]).expect(201);
      await settle(id, items[0], false).expect(201);

      const order = await reload(id);
      expect(order.items).toHaveLength(2);
      expect(order.items[0].cancelledAt).not.toBeNull();
      // Снял официант — его и записано; кассир лишь подтвердил «не брать».
      expect(order.items[0].cancelledBy).toBe(world.waiterCtx.userId);
      expect(order.items[0].cancelRequestedBy).toBe(world.waiterCtx.userId);
    });

    it('can take a line off without a waiter having asked', async () => {
      const { id, items } = await orderWithKitchen();
      await settle(id, items[0], false).expect(201);

      expect((await reload(id)).items[0].cancelledAt).not.toBeNull();
    });

    /// Кассир снимает блюдо со своего экрана и называет причину сам: до
    /// сих пор она записывалась как OTHER, и единственный след того, что
    /// произошло, терялся.
    it("records the cashier's own reason and note", async () => {
      const { id, items } = await orderWithKitchen();
      await request(server())
        .post(`/orders/${id}/items/${items[0]}/cancel`)
        .set('Authorization', `Bearer ${cashierToken}`)
        .send({ chargeGuest: false, reason: 'QUALITY', note: 'пересолено' })
        .expect(201);

      const item = (await reload(id)).items[0];
      expect(item.cancelReason).toBe('QUALITY');
      expect(item.cancelNote).toBe('пересолено');
      expect(item.cancelledBy).toBe(world.cashierCtx.userId);
    });

    it('cannot settle the same line twice', async () => {
      const { id, items } = await orderWithKitchen();
      await settle(id, items[0], false).expect(201);
      await settle(id, items[0], false).expect(400);
    });

    // Who may settle is decided by the `orders.cancel` permission on the
    // endpoint, which the seeded WAITER role does not carry. It is not
    // asserted here: this fixture deliberately grants both roles every
    // permission so the specs can test the rules layered on top of RBAC.

    it('turning the request down puts the line back, live and billed', async () => {
      const { id, items } = await orderWithKitchen();
      const before = await reload(id);

      await requestCancel(id, items[0]).expect(201);
      await request(server())
        .delete(`/orders/${id}/items/${items[0]}/cancel-request`)
        .set('Authorization', `Bearer ${cashierToken}`)
        .expect(200);

      const after = await reload(id);
      expect(after.items[0].cancelRequestedAt).toBeNull();
      expect(after.items[0].cancelledAt).toBeNull();
      expect(Number(after.total)).toBeCloseTo(Number(before.total), 2);
    });
  });

  describe('the rest of the order', () => {
    it('the other lines are untouched', async () => {
      const { id, items } = await orderWithKitchen();
      await settle(id, items[0], false).expect(201);

      const order = await reload(id);
      expect(order.items[1].cancelledAt).toBeNull();
      expect(Number(order.subtotal)).toBeCloseTo(
        Number(order.items[1].totalPrice),
        2,
      );
    });

    it('a written-off line is not reprinted to the kitchen', async () => {
      const { id, items } = await orderWithKitchen();
      await settle(id, items[0], false).expect(201);

      const printedBefore = (await reload(id)).items[0].printedAt;
      await autoPrint.flush(id);

      expect((await reload(id)).items[0].printedAt).toEqual(printedBefore);
    });

    it('cancelling every line leaves a bill of nothing but the fees', async () => {
      const { id, items } = await orderWithKitchen();
      await settle(id, items[0], false).expect(201);
      await settle(id, items[1], false).expect(201);

      const order = await reload(id);
      expect(Number(order.subtotal)).toBe(0);
      expect(Number(order.total)).toBe(0);
    });
  });

  describe('the API shape', () => {
    it('sends a derived status per line', async () => {
      const { id, items } = await orderWithKitchen();
      await requestCancel(id, items[0]).expect(201);

      const res = await request(server())
        .get(`/orders?limit=5`)
        .set('Authorization', `Bearer ${cashierToken}`)
        .expect(200);

      const order = res.body.items.find((o: { id: string }) => o.id === id);
      const line = order.items.find((i: { id: string }) => i.id === items[0]);
      const other = order.items.find((i: { id: string }) => i.id === items[1]);

      expect(line.status).toBe('CANCELLED');
      expect(line.billed).toBe(false);
      expect(other.status).toBe('SENT');
    });

    it('a settled write-off reads as cancelled and unbilled', async () => {
      const { id, items } = await orderWithKitchen();
      await settle(id, items[0], false).expect(201);

      const res = await request(server())
        .get(`/orders?limit=5`)
        .set('Authorization', `Bearer ${cashierToken}`)
        .expect(200);

      const order = res.body.items.find((o: { id: string }) => o.id === id);
      const line = order.items.find((i: { id: string }) => i.id === items[0]);
      expect(line.status).toBe('CANCELLED');
      expect(line.billed).toBe(false);
    });
  });
});

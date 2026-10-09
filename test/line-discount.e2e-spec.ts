import request from 'supertest';
import { AppFixture } from './app-fixture';
import { FakePrinter, decodeCp866 } from './fake-printer';
import { TestWorld, buildWorld } from './seed-fixture';

/// What an offer took off each dish, stored with the dish.
///
/// The order carried one discount figure for the whole bill, so the card and
/// the receipt could only show a dish at its gross price — a guest looking at
/// a line an offer had already made cheaper read the old number.
describe('the discount on a line', () => {
  const fixture = new AppFixture();
  const printer = new FakePrinter();
  let world: TestWorld;
  let token: string;

  beforeAll(async () => {
    await fixture.start();
    await printer.start();
  });
  afterAll(async () => {
    await printer.stop();
    await fixture.stop();
  });

  beforeEach(async () => {
    await fixture.reset();
    printer.reset();
    world = await buildWorld(fixture.prisma);
    token = fixture.tokenFor(world.cashierCtx);
    await fixture.prisma.branch.update({
      where: { id: world.branchId },
      data: { receiptPrinterIp: '127.0.0.1', receiptPrinterPort: printer.port },
    });
  });

  const server = () => fixture.app.getHttpServer();

  const dishPromotion = (over: Record<string, unknown> = {}) =>
    fixture.prisma.promotion.create({
      data: {
        branchId: world.branchId,
        nameEn: 'This dish -20%',
        type: 'PERCENT_OFF',
        scope: 'ITEMS',
        percent: 20,
        isActive: true,
        targets: { create: [{ role: 'APPLIES', dishId: world.dishId, quantity: 1 }] },
        ...over,
      },
    });

  const openOrder = async (quantity = 1) => {
    const res = await request(server())
      .post('/orders')
      .set('Authorization', `Bearer ${token}`)
      .send({
        orderType: 'DINE_IN',
        tableId: world.assignedTableId,
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity }],
      })
      .expect(201);
    return res.body as { id: string; items: { id: string }[] };
  };

  const lines = (orderId: string) =>
    fixture.prisma.orderItem.findMany({ where: { orderId }, orderBy: { createdAt: 'asc' } });

  it('says how much came off it', async () => {
    await dishPromotion();

    const order = await openOrder();

    const [line] = await lines(order.id);
    expect(Number(line.discountAmount)).toBe(2);
    // The gross price is untouched: it is what the dish costs, and the paper
    // still has to add up to the subtotal it prints.
    expect(Number(line.totalPrice)).toBe(10);
  });

  it('reaches the till in the order it answers with', async () => {
    await dishPromotion();

    const order = await openOrder();

    const res = await request(server())
      .get(`/orders/${order.id}`)
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    expect(res.body.items[0].discountAmount).toBe('2');
  });

  it('is nothing when no offer reached the dish', async () => {
    const order = await openOrder();

    const [line] = await lines(order.id);
    expect(Number(line.discountAmount)).toBe(0);
  });

  /// An order-scope offer is taken off the order, not off a dish. A line
  /// struck through for it would be charging the arithmetic to a dish that
  /// never earned it.
  it('stays off the lines when the offer is on the whole order', async () => {
    await dishPromotion({ scope: 'ORDER', percent: 10 });

    const order = await openOrder();

    const [line] = await lines(order.id);
    expect(Number(line.discountAmount)).toBe(0);
    const stored = await fixture.prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(Number(stored.discountTotal)).toBe(1);
  });

  it('is taken back off the line when the offer stops applying', async () => {
    const promo = await dishPromotion();
    const order = await openOrder();
    expect(Number((await lines(order.id))[0].discountAmount)).toBe(2);

    await fixture.prisma.promotion.update({
      where: { id: promo.id },
      data: { isActive: false },
    });
    // Any change to the order reprices it.
    await request(server())
      .post(`/orders/${order.id}/items`)
      .set('Authorization', `Bearer ${token}`)
      .send({ itemType: 'DISH', dishId: world.dishId, quantity: 1 })
      .expect(201);

    for (const line of await lines(order.id)) {
      expect(Number(line.discountAmount)).toBe(0);
    }
  });

  it('adds up to the order discount it is a part of', async () => {
    await dishPromotion();

    const order = await openOrder(3);

    const [line] = await lines(order.id);
    const stored = await fixture.prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(Number(line.discountAmount)).toBe(Number(stored.discountTotal));
  });

  /// Every write to a synced table puts a row in the outbox. A reprice that
  /// rewrote every line each time would push the same numbers across the wire
  /// all day, and the box pays for that in bandwidth it does not have.
  it('leaves a line alone when its figure has not moved', async () => {
    await dishPromotion();
    const order = await openOrder();
    const lineId = (await lines(order.id))[0].id;
    const writesFor = async (id: string) => {
      const [{ count }] = await fixture.prisma.$queryRawUnsafe<{ count: bigint }[]>(
        `SELECT count(*) FROM sync_outbox WHERE table_name = 'order_items' AND row_pk = $1`,
        id,
      );
      return Number(count);
    };
    const before = await writesFor(lineId);

    // Another dish, which no offer reaches: the order is repriced, and the
    // first line's discount is exactly what it already was.
    await request(server())
      .post(`/orders/${order.id}/items`)
      .set('Authorization', `Bearer ${token}`)
      .send({ itemType: 'DISH', dishId: world.altDishId, quantity: 1 })
      .expect(201);

    expect(await writesFor(lineId)).toBe(before);
  });

  /// The paper a guest actually reads. Striking a price through is not
  /// something a thermal printer can do, so what came off is printed under the
  /// dish it came off, with the money in the column the eye runs down.
  describe('on the paper', () => {
    const printedText = async () => {
      // Printing is best-effort and fired off the request; give the socket a
      // moment to land.
      for (let i = 0; i < 50 && printer.received.length === 0; i++) {
        await new Promise((r) => setTimeout(r, 20));
      }
      return decodeCp866(Buffer.concat(printer.received)).split('\n');
    };

    it('names the offer under the dish it came off', async () => {
      await dishPromotion();
      const order = await openOrder();

      await request(server())
        .post(`/orders/${order.id}/bill`)
        .set('Authorization', `Bearer ${token}`)
        .expect(201);

      const text = await printedText();
      const offer = text.find((l) => l.includes('This dish -20%'));
      expect(offer).toBeDefined();
      expect(offer).toContain('-2.00');
      expect(text.indexOf(offer!)).toBeGreaterThan(
        text.findIndex((l) => l.includes('10.00')),
      );
    });

    /// A table splitting the bill takes the discount of the dishes it is
    /// paying for — one of three lemonades carries one third of what the
    /// offer took off them.
    it('scales what it prints to the part being paid for', async () => {
      await dishPromotion();
      const order = await openOrder(3);

      await request(server())
        .post(`/orders/${order.id}/bill`)
        .set('Authorization', `Bearer ${token}`)
        .send({ lines: [{ itemId: order.items[0].id, quantity: 1 }] })
        .expect(201);

      const text = await printedText();
      const offer = text.find((l) => l.includes('This dish -20%'));
      expect(offer).toBeDefined();
      // 6.00 came off three; one of them carries 2.00.
      expect(offer).toContain('-2.00');
    });

    it('prints nothing under a dish no offer reached', async () => {
      const order = await openOrder();

      await request(server())
        .post(`/orders/${order.id}/bill`)
        .set('Authorization', `Bearer ${token}`)
        .expect(201);

      const text = await printedText();
      expect(text.some((l) => l.includes('-20%'))).toBe(false);
    });
  });
});

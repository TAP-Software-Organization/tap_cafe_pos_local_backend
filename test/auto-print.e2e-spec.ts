import request from 'supertest';
import { AutoPrintService } from '../src/modules/kitchen/auto-print.service';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// Kitchen tickets go out on their own, a pause after the last dish is added.
/// The quiet period is a wall-clock timer, so these drive `flush` directly
/// rather than waiting thirty seconds per assertion — what matters is what a
/// flush does, not that setTimeout works.
describe('auto-printing kitchen tickets', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let token: string;
  let autoPrint: AutoPrintService;

  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    token = fixture.tokenFor(world.cashierCtx);
    autoPrint = fixture.app.get(AutoPrintService);
  });

  const item = (quantity = 1) => ({
    itemType: 'DISH',
    dishId: world.dishId,
    quantity,
  });

  async function openOrder(): Promise<string> {
    const res = await request(fixture.app.getHttpServer())
      .post('/orders')
      .set('Authorization', `Bearer ${token}`)
      .send({ orderType: 'DINE_IN', tableId: world.assignedTableId, items: [item()] })
      .expect(201);
    return res.body.id;
  }

  const reload = (id: string) =>
    fixture.prisma.order.findUniqueOrThrow({
      where: { id },
      include: { items: true },
    });

  /// The ticket goes out on a timer of its own, so the test waits for it
  /// rather than assuming the exact tick it lands on.
  ///
  /// It waits on the paper, not on the status. The order is handed to the
  /// kitchen before anything is printed — the screens must not wait for a
  /// printer — so the status now flips a moment early and is no longer the
  /// signal that a ticket has come out.
  async function settled(id: string) {
    for (let attempt = 0; attempt < 40; attempt++) {
      const order = await reload(id);
      if (order.items.every((i) => i.printedAt !== null)) return order;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return reload(id);
  }

  it('prints a new order without anyone waiting for it', async () => {
    // The cafe's own setting: no pause at all.
    const previous = process.env.KITCHEN_TICKET_QUIET_MS;
    process.env.KITCHEN_TICKET_QUIET_MS = '0';
    const orderId = await openOrder();
    process.env.KITCHEN_TICKET_QUIET_MS = previous;

    // No quiet period any more: the pass hears about a walk-in as it is
    // ordered, not half a minute later.
    const order = await settled(orderId);
    expect(order.orderStatus).toBe('SENT_TO_KITCHEN');
    expect(order.items[0].printedAt).not.toBeNull();
  });

  it('moves the order to SENT_TO_KITCHEN once everything is printed', async () => {
    const orderId = await openOrder();

    await autoPrint.flush(orderId);

    const order = await reload(orderId);
    expect(order.orderStatus).toBe('SENT_TO_KITCHEN');
    expect(order.sentAt).not.toBeNull();
    expect(order.items.every((i) => i.printedAt !== null)).toBe(true);
  });

  it('prints only what the kitchen has not seen', async () => {
    const orderId = await openOrder();
    await autoPrint.flush(orderId);
    const firstStamp = (await reload(orderId)).items[0].printedAt;

    // A guest orders more onto an order the kitchen already has.
    await request(fixture.app.getHttpServer())
      .post(`/orders/${orderId}/items`)
      .set('Authorization', `Bearer ${token}`)
      .send(item(2))
      .expect(201);
    await autoPrint.flush(orderId);

    const order = await reload(orderId);
    const stamps = order.items.map((i) => i.printedAt?.getTime());
    expect(order.items).toHaveLength(2);
    // The first dish keeps its original stamp — it was not reprinted.
    expect(stamps[0]).toBe(firstStamp?.getTime());
    expect(stamps[1]).not.toBe(firstStamp?.getTime());
  });

  it('still lets items be added after the order reached the kitchen', async () => {
    // Otherwise the follow-up order the whole feature is built around could
    // never be taken.
    const orderId = await openOrder();
    await autoPrint.flush(orderId);

    await request(fixture.app.getHttpServer())
      .post(`/orders/${orderId}/items`)
      .set('Authorization', `Bearer ${token}`)
      .send(item())
      .expect(201);
  });

  it('leaves a guest order alone until a waiter accepts it', async () => {
    const pending = await fixture.prisma.order.create({
      data: {
        tenantId: world.tenantId,
        branchId: world.branchId,
        shiftId: world.shiftId,
        tableId: world.otherTableId,
        orderNumber: 999,
        orderType: 'DINE_IN',
        orderStatus: 'PENDING',
        items: {
          create: [
            {
              itemType: 'DISH',
              dishId: world.dishId,
              nameSnapshot: 'Latte',
              priceSnapshot: 10,
              quantity: 1,
              unitPrice: 10,
              totalPrice: 10,
              kitchenStationId: world.stationId,
            },
          ],
        },
      },
    });

    await autoPrint.flush(pending.id);

    const after = await reload(pending.id);
    expect(after.orderStatus).toBe('PENDING');
    expect(after.items[0].printedAt).toBeNull();
  });

  it('does nothing for a cancelled order', async () => {
    // Built straight in the database rather than opened and then cancelled:
    // with no quiet period an order opened through the API is on paper before
    // the cancel could arrive, which is the point of removing the pause.
    const cancelled = await fixture.prisma.order.create({
      data: {
        tenantId: world.tenantId,
        branchId: world.branchId,
        shiftId: world.shiftId,
        tableId: world.otherTableId,
        orderNumber: 998,
        orderType: 'DINE_IN',
        orderStatus: 'CANCELLED',
        items: {
          create: [
            {
              itemType: 'DISH',
              dishId: world.dishId,
              nameSnapshot: 'Latte',
              priceSnapshot: 10,
              quantity: 1,
              unitPrice: 10,
              totalPrice: 10,
              kitchenStationId: world.stationId,
            },
          ],
        },
      },
    });

    await autoPrint.flush(cancelled.id);

    const order = await reload(cancelled.id);
    expect(order.orderStatus).toBe('CANCELLED');
    expect(order.items[0].printedAt).toBeNull();
  });

  it('treats a station with no printer as nothing to print', async () => {
    // Otherwise a cafe that has not wired a printer yet would have every order
    // stuck in a retry loop, alarming the cashier for ever.
    const orderId = await openOrder();
    const station = await fixture.prisma.kitchenStation.findUniqueOrThrow({
      where: { id: world.stationId },
    });
    expect(station.printerIp).toBeNull();

    await autoPrint.flush(orderId);

    expect((await reload(orderId)).orderStatus).toBe('SENT_TO_KITCHEN');
  });

  it('hands the order to the kitchen even when the printer is unreachable', async () => {
    // The screen and the printer are two outputs, not one. This used to hold
    // the order at OPEN until paper came out, and the kitchen screens list
    // what has been sent — so a branch with no working printer accepted
    // orders the kitchen never heard about. The paper keeps being chased
    // below; the food stops waiting on it.
    await fixture.prisma.kitchenStation.update({
      where: { id: world.stationId },
      // Nothing listens here; the socket refuses immediately.
      data: { printerIp: '127.0.0.1', printerPort: 9 },
    });
    const orderId = await openOrder();

    await autoPrint.flush(orderId);

    const order = await reload(orderId);
    expect(order.orderStatus).toBe('SENT_TO_KITCHEN');
    expect(order.sentAt).not.toBeNull();
    // What did not happen is the printing, and the line still says so.
    expect(order.items[0].printedAt).toBeNull();
  });

  describe('чек, который не вышел вовремя (Lounge Bar, 22 дек 2026)', () => {
    /// Заказ ушёл на кухню, а бумага — нет: строка не напечатана.
    async function missedLine(patch: Record<string, unknown>) {
      const orderId = await openOrder();
      await settled(orderId);
      const [line] = (await reload(orderId)).items;
      await fixture.prisma.orderItem.update({ where: { id: line.id }, data: { printedAt: null, ...patch } });
      return { orderId, lineId: line.id };
    }
    const printedAt = async (id: string) => (await fixture.prisma.orderItem.findUniqueOrThrow({ where: { id } })).printedAt;

    it('допечатывает строку, которая не вышла час назад', async () => {
      const { orderId, lineId } = await missedLine({ createdAt: new Date(Date.now() - 3_600_000) });
      await autoPrint.flush(orderId);
      expect(await printedAt(lineId)).not.toBeNull();
    });

    it('вчерашнюю строку больше не печатает', async () => {
      const { orderId, lineId } = await missedLine({ createdAt: new Date(Date.now() - 20 * 3_600_000) });
      await autoPrint.flush(orderId);
      expect(await printedAt(lineId)).toBeNull();
    });

    it('не печатает то, что повар уже начал по экрану', async () => {
      const { orderId, lineId } = await missedLine({ kitchenStatus: 'COOKING', kitchenStartedAt: new Date() });
      await autoPrint.flush(orderId);
      expect(await printedAt(lineId)).toBeNull();
    });
  });
});

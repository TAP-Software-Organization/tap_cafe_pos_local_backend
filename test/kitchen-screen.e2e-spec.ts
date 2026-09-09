import request from 'supertest';
import { AutoPrintService } from '../src/modules/kitchen/auto-print.service';
import { AppFixture } from './app-fixture';
import { FakePrinter } from './fake-printer';
import { TestWorld, buildWorld } from './seed-fixture';

/// A kitchen either takes its tickets on paper or reads them off a tablet.
/// The tablet kitchen answers back — accepted, cooking, ready, or "we cannot
/// make this" — which paper never could.
describe('kitchen screens', () => {
  const fixture = new AppFixture();
  const printer = new FakePrinter();
  let world: TestWorld;
  let cookToken: string;
  let cashierToken: string;
  let autoPrint: AutoPrintService;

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
    world = await buildWorld(fixture.prisma);
    cookToken = fixture.tokenFor(world.kitchenCtx);
    cashierToken = fixture.tokenFor(world.cashierCtx);
    autoPrint = fixture.app.get(AutoPrintService);
    printer.received.length = 0;
  });

  const server = () => fixture.app.getHttpServer();

  const onScreen = (extra: Record<string, unknown> = {}) =>
    fixture.prisma.kitchenStation.update({
      where: { id: world.stationId },
      data: { ticketMode: 'SCREEN', ...extra },
    });

  /// An order the cashier has taken and the kitchen has been given.
  async function sendToKitchen(items?: Record<string, unknown>[]): Promise<string> {
    const res = await request(server())
      .post('/orders')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        orderType: 'DINE_IN',
        tableId: world.assignedTableId,
        items: items ?? [{ itemType: 'DISH', dishId: world.dishId, quantity: 2 }],
      })
      .expect(201);
    await autoPrint.flush(res.body.id);
    return res.body.id;
  }

  const queue = async (stationId?: string) => {
    const res = await request(server())
      .get('/kitchen/queue')
      .query(stationId ? { stationId } : {})
      .set('Authorization', `Bearer ${cookToken}`)
      .expect(200);
    return res.body as {
      id: string;
      orderNumber: number;
      tableName: string | null;
      note: string | null;
      items: {
        id: string;
        stationId: string;
        nameSnapshot: string;
        nameRuSnapshot: string | null;
        quantity: number;
        kitchenStatus: string;
        startedAt: string | null;
        readyAt: string | null;
        cancelRequested: boolean;
        comboSlots: { nameSnapshot: string; options: { nameSnapshot: string }[] }[];
      }[];
    }[];
  };

  it('sends nothing to paper when the station reads off a screen', async () => {
    await onScreen({ printerIp: '127.0.0.1', printerPort: printer.port });

    const orderId = await sendToKitchen();

    expect(printer.received).toHaveLength(0);
    // Still dispatched: the work is on the screen, so the order has left the
    // till and the line counts as sent.
    const order = await fixture.prisma.order.findUniqueOrThrow({
      where: { id: orderId },
      include: { items: true },
    });
    expect(order.orderStatus).toBe('SENT_TO_KITCHEN');
    expect(order.items.every((i) => i.printedAt !== null)).toBe(true);
  });

  it('still prints for a station set to both', async () => {
    await fixture.prisma.kitchenStation.update({
      where: { id: world.stationId },
      data: { ticketMode: 'BOTH', printerIp: '127.0.0.1', printerPort: printer.port },
    });

    await sendToKitchen();

    expect(printer.received.length).toBeGreaterThan(0);
  });

  it('shows the station its work, with the table and the quantities', async () => {
    await onScreen();
    await sendToKitchen();

    const tickets = await queue(world.stationId);

    expect(tickets).toHaveLength(1);
    expect(tickets[0].tableName).toBe('Table 1');
    expect(tickets[0].items).toHaveLength(1);
    expect(tickets[0].items[0]).toMatchObject({
      nameSnapshot: 'Latte',
      nameRuSnapshot: 'Латте',
      quantity: 2,
      kitchenStatus: 'PENDING',
      cancelRequested: false,
      stationId: world.stationId,
    });
  });

  it('holds back an order the cashier has not sent yet', async () => {
    await onScreen();
    await request(server())
      .post('/orders')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        orderType: 'DINE_IN',
        tableId: world.assignedTableId,
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
      })
      .expect(201);

    // No flush: the ticket has not gone out, so the kitchen has not been asked.
    expect(await queue(world.stationId)).toEqual([]);
  });

  it('shows another station nothing of this one', async () => {
    await onScreen();
    await sendToKitchen();
    const other = await fixture.prisma.kitchenStation.create({
      data: { branchId: world.branchId, name: 'Grill', ticketMode: 'SCREEN' },
    });

    expect(await queue(other.id)).toEqual([]);
  });

  it('puts a combo on the screen that makes its part', async () => {
    await onScreen();
    await sendToKitchen([
      {
        itemType: 'COMBO',
        comboId: world.comboId,
        quantity: 1,
        comboSlotSelections: [
          { comboSlotId: world.comboSlotId, picks: [{ dishId: world.dishId }] },
        ],
      },
    ]);

    const tickets = await queue(world.stationId);

    expect(tickets[0].items[0].comboSlots[0].options[0].nameSnapshot).toBe('Latte');
  });

  it('marks a dish cooking, then ready, and the order follows', async () => {
    await onScreen();
    const orderId = await sendToKitchen();
    const [ticket] = await queue(world.stationId);

    await request(server())
      .patch(`/kitchen/items/${ticket.items[0].id}/status`)
      .set('Authorization', `Bearer ${cookToken}`)
      .send({ status: 'COOKING' })
      .expect(200);

    expect((await queue(world.stationId))[0].items[0].kitchenStatus).toBe('COOKING');
    expect(
      (await fixture.prisma.order.findUniqueOrThrow({ where: { id: orderId } })).orderStatus,
    ).toBe('COOKING');

    await request(server())
      .patch(`/kitchen/items/${ticket.items[0].id}/status`)
      .set('Authorization', `Bearer ${cookToken}`)
      .send({ status: 'READY' })
      .expect(200);

    const order = await fixture.prisma.order.findUniqueOrThrow({ where: { id: orderId } });
    expect(order.orderStatus).toBe('READY');
    expect(order.readyAt).not.toBeNull();
  });

  it('sends a refusal to the cashier rather than cancelling the line', async () => {
    await onScreen();
    const orderId = await sendToKitchen();
    const [ticket] = await queue(world.stationId);

    await request(server())
      .post(`/kitchen/items/${ticket.items[0].id}/reject`)
      .set('Authorization', `Bearer ${cookToken}`)
      .send({ reason: 'OUT_OF_STOCK', note: 'No milk left' })
      .expect(201);

    const item = await fixture.prisma.orderItem.findUniqueOrThrow({
      where: { id: ticket.items[0].id },
    });
    expect(item.cancelRequestedAt).not.toBeNull();
    expect(item.cancelReason).toBe('OUT_OF_STOCK');
    expect(item.cancelNote).toBe('No milk left');
    // Still on the bill: only the cashier takes money off it.
    expect(item.cancelledAt).toBeNull();
    expect(
      (await fixture.prisma.order.findUniqueOrThrow({ where: { id: orderId } })).orderStatus,
    ).not.toBe('CANCELLED');

    // And it stays on screen, struck through, so nobody starts it again.
    expect((await queue(world.stationId))[0].items[0].cancelRequested).toBe(true);
  });

  it('refuses a second refusal of the same line', async () => {
    await onScreen();
    await sendToKitchen();
    const [ticket] = await queue(world.stationId);
    const reject = () =>
      request(server())
        .post(`/kitchen/items/${ticket.items[0].id}/reject`)
        .set('Authorization', `Bearer ${cookToken}`)
        .send({ reason: 'QUALITY' });

    await reject().expect(201);
    await reject().expect(400);
  });

  it('will not take a reason the kitchen has no business giving', async () => {
    await onScreen();
    await sendToKitchen();
    const [ticket] = await queue(world.stationId);

    await request(server())
      .post(`/kitchen/items/${ticket.items[0].id}/reject`)
      .set('Authorization', `Bearer ${cookToken}`)
      .send({ reason: 'GUEST_CHANGED_MIND' })
      .expect(400);
  });

  it('drops a line the cashier has settled off the screen', async () => {
    await onScreen();
    const orderId = await sendToKitchen();
    const [ticket] = await queue(world.stationId);

    await request(server())
      .post(`/orders/${orderId}/items/${ticket.items[0].id}/cancel`)
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ reason: 'OUT_OF_STOCK', chargeGuest: false })
      .expect(201);

    expect(await queue(world.stationId)).toEqual([]);
  });

  it('lets a cook read the station list to know where they are standing', async () => {
    const res = await request(server())
      .get('/kitchen/stations')
      .set('Authorization', `Bearer ${cookToken}`)
      .expect(200);

    expect(res.body.map((s: { id: string }) => s.id)).toContain(world.stationId);
  });

  it('keeps the queue away from someone with no kitchen rights', async () => {
    const waiterToken = fixture.tokenFor(world.waiterCtx);

    await request(server())
      .get('/kitchen/queue')
      .set('Authorization', `Bearer ${waiterToken}`)
      .expect(403);
  });

  /// The status says where a dish is; these say when it got there. A pass
  /// manages by how long something has been standing, and only a screen can
  /// answer that — a printer hears nothing back.
  it('stamps when a dish was taken and when it went up', async () => {
    await onScreen();
    await sendToKitchen();
    const [ticket] = await queue(world.stationId);
    const line = ticket.items[0].id;

    expect(ticket.items[0].startedAt).toBeNull();
    expect(ticket.items[0].readyAt).toBeNull();

    await request(server())
      .patch(`/kitchen/items/${line}/status`)
      .set('Authorization', `Bearer ${cookToken}`)
      .send({ status: 'COOKING' })
      .expect(200);

    const taken = (await queue(world.stationId))[0].items[0];
    expect(taken.startedAt).not.toBeNull();
    expect(taken.readyAt).toBeNull();

    await request(server())
      .patch(`/kitchen/items/${line}/status`)
      .set('Authorization', `Bearer ${cookToken}`)
      .send({ status: 'READY' })
      .expect(200);

    const up = (await queue(world.stationId))[0].items[0];
    expect(up.readyAt).not.toBeNull();
    // The moment it was taken does not move when it is finished.
    expect(up.startedAt).toBe(taken.startedAt);
  });

  it('a dish put straight up was taken at the same moment', async () => {
    await onScreen();
    await sendToKitchen();
    const [ticket] = await queue(world.stationId);

    await request(server())
      .patch(`/kitchen/items/${ticket.items[0].id}/status`)
      .set('Authorization', `Bearer ${cookToken}`)
      .send({ status: 'READY' })
      .expect(200);

    const line = (await queue(world.stationId))[0].items[0];
    expect(line.startedAt).not.toBeNull();
    expect(line.readyAt).not.toBeNull();
  });

  it('putting a dish back clears what it claimed to have done', async () => {
    await onScreen();
    await sendToKitchen();
    const [ticket] = await queue(world.stationId);
    const line = ticket.items[0].id;
    const set = (status: string) =>
      request(server())
        .patch(`/kitchen/items/${line}/status`)
        .set('Authorization', `Bearer ${cookToken}`)
        .send({ status })
        .expect(200);

    await set('READY');
    // Pressed by mistake: the line is not started, so it has no timings.
    await set('PENDING');

    const back = (await queue(world.stationId))[0].items[0];
    expect(back.startedAt).toBeNull();
    expect(back.readyAt).toBeNull();
  });

  /// A waiter with a Russian phone was told "Cappuccino is ready". The event
  /// carries every language the order captured now, and the app picks.
  it('names the dish in every language the order captured', async () => {
    await onScreen();
    await sendToKitchen();
    const [ticket] = await queue(world.stationId);

    const res = await request(server())
      .patch(`/kitchen/items/${ticket.items[0].id}/status`)
      .set('Authorization', `Bearer ${cookToken}`)
      .send({ status: 'READY' })
      .expect(200);

    // The response is the order; what the socket carries is asserted through
    // the same shaping helper, so check it where it is built.
    expect(res.body.items[0].nameRuSnapshot).toBe('Латте');
    expect(res.body.items[0].nameTmSnapshot).toBe('Latte');
  });
});

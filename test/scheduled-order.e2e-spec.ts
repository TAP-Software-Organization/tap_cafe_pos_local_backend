import request from 'supertest';
import { AutoPrintService } from '../src/modules/kitchen/auto-print.service';
import { AppFixture } from './app-fixture';
import { FakePrinter } from './fake-printer';
import { TestWorld, buildWorld } from './seed-fixture';

/// Заказ ко времени (Rasul, 6 Dec 2026): the food is to be ready at 18:30 —
/// at a table, to take away or for delivery. The kitchen gets it half an hour before — not when it is taken —
/// once, the usual way: stations, the pass, the printer's language.
describe('an order taken for a time', () => {
  const fixture = new AppFixture();
  const printer = new FakePrinter();
  let world: TestWorld;
  let token: string;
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
    printer.reset();
    world = await buildWorld(fixture.prisma);
    token = fixture.tokenFor(world.cashierCtx);
    autoPrint = fixture.app.get(AutoPrintService);
    await fixture.prisma.kitchenStation.update({
      where: { id: world.stationId },
      data: { printerIp: '127.0.0.1', printerPort: printer.port, language: 'ru' },
    });
  });

  const api = () => request(fixture.app.getHttpServer());
  const minutes = (n: number) => new Date(Date.now() + n * 60_000).toISOString();
  const settle = () => new Promise((r) => setTimeout(r, 300));
  const reload = (id: string) =>
    fixture.prisma.order.findUniqueOrThrow({ where: { id }, include: { items: true } });

  async function takeaway(scheduledFor?: string | null): Promise<string> {
    const res = await api()
      .post('/orders')
      .set('Authorization', `Bearer ${token}`)
      .send({
        orderType: 'TAKEAWAY',
        customerName: 'Aman',
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
        ...(scheduledFor !== undefined ? { scheduledFor } : {}),
      })
      .expect(201);
    return res.body.id;
  }

  /// Pretend the clock reached half an hour before: move the time, not the clock.
  const comeDue = (id: string) =>
    fixture.prisma.order.update({ where: { id }, data: { scheduledFor: new Date(Date.now() + 29 * 60_000) } });

  it('keeps the time on the order and in what the till reads', async () => {
    const when = minutes(120);
    const id = await takeaway(when);
    const res = await api().get(`/orders/${id}`).set('Authorization', `Bearer ${token}`).expect(200);
    expect(new Date(res.body.scheduledFor).toISOString()).toBe(when);
  });

  it('does not print ahead of time, and prints once when half an hour is left', async () => {
    const id = await takeaway(minutes(120));
    await autoPrint.flush(id);
    await (autoPrint as unknown as { sweep(): Promise<void> }).sweep();
    await settle();

    let order = await reload(id);
    expect(printer.received).toHaveLength(0);
    expect(order.orderStatus).toBe('OPEN');
    expect(order.sentAt).toBeNull();

    await comeDue(id);
    await autoPrint.flush(id);
    await settle();
    order = await reload(id);
    expect(order.orderStatus).toBe('SENT_TO_KITCHEN');
    expect(order.items.every((i) => i.printedAt)).toBe(true);
    expect(printer.printed).toContain('Латте');
    const tickets = printer.received.length;
    expect(tickets).toBeGreaterThan(0);

    await autoPrint.flush(id);
    await (autoPrint as unknown as { sweep(): Promise<void> }).sweep();
    await settle();
    expect(printer.received).toHaveLength(tickets);
  });

  /// Rasul: it is the time the food is to be ready, not a delivery time — a
  /// table can ask for it too («горячее к 19:00»).
  it('holds a table order for a time the same way', async () => {
    const res = await api()
      .post('/orders')
      .set('Authorization', `Bearer ${token}`)
      .send({
        orderType: 'DINE_IN',
        tableId: world.assignedTableId,
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
        scheduledFor: minutes(90),
      })
      .expect(201);
    await autoPrint.flush(res.body.id);
    await settle();
    expect(printer.received).toHaveLength(0);

    await comeDue(res.body.id);
    await autoPrint.flush(res.body.id);
    await settle();
    expect((await reload(res.body.id)).sentAt).not.toBeNull();
    expect(printer.received.length).toBeGreaterThan(0);
  });

  it('prints at once when the time is less than half an hour away', async () => {
    const id = await takeaway(minutes(20));
    await autoPrint.flush(id);
    await settle();
    expect((await reload(id)).sentAt).not.toBeNull();
    expect(printer.received.length).toBeGreaterThan(0);
  });

  it('prints at once as soon as possible, as before', async () => {
    const id = await takeaway(null);
    await autoPrint.flush(id);
    expect((await reload(id)).sentAt).not.toBeNull();
  });

  it('follows the new time when the guest moves it before the kitchen has it', async () => {
    const id = await takeaway(minutes(120));
    await autoPrint.flush(id);
    expect((await reload(id)).sentAt).toBeNull();

    // Moved later: still waits.
    await api()
      .patch(`/orders/${id}/details`)
      .set('Authorization', `Bearer ${token}`)
      .send({ scheduledFor: minutes(240) })
      .expect(200);
    await autoPrint.flush(id);
    expect((await reload(id)).sentAt).toBeNull();

    // Moved to «now»: the kitchen gets it straight away.
    await api()
      .patch(`/orders/${id}/details`)
      .set('Authorization', `Bearer ${token}`)
      .send({ scheduledFor: null })
      .expect(200);
    await autoPrint.flush(id);
    await settle();
    expect((await reload(id)).sentAt).not.toBeNull();
    expect(printer.received.length).toBeGreaterThan(0);
  });

  it('prints nothing for an order cancelled before its time', async () => {
    const id = await takeaway(minutes(120));
    await autoPrint.flush(id);
    await api()
      .post(`/orders/${id}/cancel`)
      .set('Authorization', `Bearer ${token}`)
      .send({ reason: 'Гость передумал' })
      .expect(201);

    await comeDue(id);
    await autoPrint.flush(id);
    await (autoPrint as unknown as { sweep(): Promise<void> }).sweep();
    await settle();
    expect(printer.received).toHaveLength(0);
    expect((await reload(id)).sentAt).toBeNull();
  });

  it('refuses a time that is not a time', async () => {
    await api()
      .post('/orders')
      .set('Authorization', `Bearer ${token}`)
      .send({
        orderType: 'TAKEAWAY',
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
        scheduledFor: 'к шести',
      })
      .expect(400);
  });
});

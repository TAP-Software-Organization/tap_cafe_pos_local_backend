import request from 'supertest';
import { AutoPrintService } from '../src/modules/kitchen/auto-print.service';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// Расул, 17 дек 2026: «когда на один столик открыто несколько заказов, и с
/// меню приходит новый заказ, официант мог выбирать, в какой именно заказ
/// добавить блюдо».
///
/// Планшет кладёт заказ гостя на основной счёт стола: гость про счета ничего
/// не говорил. Компания, которая попросила считать врозь, сидит за тем же
/// столом с несколькими счетами — и кто из них заказал, знает только
/// официант. Поэтому блюда можно перенести, пока их никто не принял.
describe('в какой счёт стола ложится заказ с планшета', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let waiter: string;
  let cashier: string;
  let autoPrint: AutoPrintService;

  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    waiter = fixture.tokenFor(world.waiterCtx);
    cashier = fixture.tokenFor(world.cashierCtx);
    autoPrint = fixture.app.get(AutoPrintService);
  });

  const server = () => fixture.app.getHttpServer();
  const as = (token: string) => ({ Authorization: `Bearer ${token}` });

  const reload = (id: string) =>
    fixture.prisma.order.findUniqueOrThrow({
      where: { id },
      include: { items: { orderBy: { sortOrder: 'asc' } } },
    });

  /// Основной счёт стола, уже на кухне.
  const mainBill = async () => {
    const res = await request(server())
      .post('/orders')
      .set(as(cashier))
      .send({
        orderType: 'DINE_IN',
        tableId: world.assignedTableId,
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
        overrideBookingHold: true,
      })
      .expect(201);
    await autoPrint.flush(res.body.id);
    return res.body.id as string;
  };

  /// Второй счёт того же стола — «считайте нас отдельно».
  const secondBill = async () => {
    const res = await request(server())
      .post('/orders')
      .set(as(cashier))
      .send({
        orderType: 'DINE_IN',
        tableId: world.assignedTableId,
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
        newBill: true,
        overrideBookingHold: true,
      })
      .expect(201);
    return res.body.id as string;
  };

  /// Гость заказал с планшета за этим столом.
  const guestOrders = (quantity = 1) =>
    request(server())
      .post('/public/orders')
      .send({
        tableId: world.assignedTableId,
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity }],
      })
      .expect(201);

  const move = (from: string, body: Record<string, unknown>) =>
    request(server()).post(`/orders/${from}/move-items`).set(as(waiter)).send(body);

  const waitingOn = async (id: string) =>
    (await reload(id)).items.filter((i) => i.lockedAt === null && i.cancelledAt === null);

  it('заказ с планшета ложится на основной счёт, а не на отделённый', async () => {
    const main = await mainBill();
    const second = await secondBill();

    const guest = await guestOrders();

    expect(guest.body.id).toBe(main);
    expect((await reload(second)).items).toHaveLength(1);
  });

  it('официант переносит непринятые блюда во второй счёт', async () => {
    const main = await mainBill();
    const second = await secondBill();
    await guestOrders(2);

    const moved = await move(main, { targetOrderId: second }).expect(201);

    expect(moved.body.id).toBe(second);
    // Блюдо ушло вместе со своей ценой: счета пересчитаны оба.
    const [a, b] = [await reload(main), await reload(second)];
    expect(a.items).toHaveLength(1);
    expect(b.items).toHaveLength(2);
    expect(Number(a.total)).toBe(10);
    expect(Number(b.total)).toBe(30);
  });

  /// Главное: перенос — это ещё не приём. Кухня о блюдах узнаёт, когда
  /// официант их отправит, и дорога назад остаётся.
  it('перенесённое остаётся непринятым и на кухню не уходит', async () => {
    const main = await mainBill();
    const second = await secondBill();
    await guestOrders();

    await move(main, { targetOrderId: second }).expect(201);

    const waiting = await waitingOn(second);
    expect(waiting).toHaveLength(1);
    await autoPrint.flush(second);
    expect((await waitingOn(second))).toHaveLength(1);

    // И отправляются той же кнопкой, что всегда.
    await request(server()).post(`/orders/${second}/accept-items`).set(as(waiter)).expect(201);
    expect(await waitingOn(second)).toHaveLength(0);
  });

  it('переносится только названная строка, остальное остаётся', async () => {
    const main = await mainBill();
    const second = await secondBill();
    await guestOrders();
    await guestOrders();

    const waiting = await waitingOn(main);
    expect(waiting).toHaveLength(2);
    await move(main, { targetOrderId: second, itemIds: [waiting[0].id] }).expect(201);

    expect(await waitingOn(main)).toHaveLength(1);
    expect(await waitingOn(second)).toHaveLength(1);
  });

  it('принятое блюдо не переносится: это уже разделение счёта', async () => {
    const main = await mainBill();
    const second = await secondBill();

    const res = await move(main, { targetOrderId: second }).expect(400);
    expect(res.body.message).toContain('no items waiting');
  });

  it('чужую строку выдают за свою — отказ', async () => {
    const main = await mainBill();
    const second = await secondBill();
    await guestOrders();
    const foreign = (await reload(second)).items[0];

    const res = await move(main, { targetOrderId: second, itemIds: [foreign.id] }).expect(400);
    expect(res.body.message).toContain('not waiting');
    expect(await waitingOn(main)).toHaveLength(1);
  });

  it('в счёт другого стола переносить нельзя', async () => {
    const main = await mainBill();
    await guestOrders();
    const elsewhere = await request(server())
      .post('/orders')
      .set(as(cashier))
      .send({
        orderType: 'DINE_IN',
        tableId: world.otherTableId,
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
        overrideBookingHold: true,
      })
      .expect(201);

    const res = await move(main, { targetOrderId: elsewhere.body.id }).expect(400);
    expect(res.body.message).toContain('same table');
  });

  it('в закрытый счёт переносить нельзя', async () => {
    const main = await mainBill();
    const second = await secondBill();
    await guestOrders();
    await fixture.prisma.order.update({
      where: { id: second },
      data: { orderStatus: 'CLOSED', closedAt: new Date() },
    });

    const res = await move(main, { targetOrderId: second }).expect(400);
    expect(res.body.message).toContain('closed');
    expect(await waitingOn(main)).toHaveLength(1);
  });

  /// Два официанта у одного стола: пока первый выбирал счёт, второй принял.
  it('уже принятые блюда переносить поздно, и об этом говорят', async () => {
    const main = await mainBill();
    const second = await secondBill();
    await guestOrders();

    await request(server()).post(`/orders/${main}/accept-items`).set(as(waiter)).expect(201);

    const res = await move(main, { targetOrderId: second }).expect(400);
    expect(res.body.message).toContain('no items waiting');
  });

  it('перенос записан в журнал заказа', async () => {
    const main = await mainBill();
    const second = await secondBill();
    await guestOrders();

    await move(main, { targetOrderId: second }).expect(201);

    const events = await fixture.prisma.orderEvent.findMany({
      where: { action: 'order.pending_moved' },
    });
    expect(events).toHaveLength(1);
    const target = await reload(second);
    expect((events[0].details as Record<string, unknown>).to).toBe(target.orderNumber);
  });
});

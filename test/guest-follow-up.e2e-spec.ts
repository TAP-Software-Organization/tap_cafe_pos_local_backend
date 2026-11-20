import request from 'supertest';
import { AutoPrintService } from '../src/modules/kitchen/auto-print.service';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// A guest who orders again at a table whose order is already with the kitchen
/// used to send straight to the pass: the items were appended to the live
/// order and auto-printed, with nothing for a waiter to approve. Now the new
/// lines wait for acceptance, and only the new lines — the half the kitchen
/// already has stays sent.
describe('a guest ordering again on an accepted order', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let waiterToken: string;
  let autoPrint: AutoPrintService;

  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    waiterToken = fixture.tokenFor(world.waiterCtx);
    autoPrint = fixture.app.get(AutoPrintService);
  });

  const server = () => fixture.app.getHttpServer();

  const guestOrders = (quantity = 1) =>
    request(server())
      .post('/public/orders')
      .send({
        tableId: world.assignedTableId,
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity }],
      })
      .expect(201);

  const reload = (id: string) =>
    fixture.prisma.order.findUniqueOrThrow({
      where: { id },
      include: { items: { orderBy: { sortOrder: 'asc' } } },
    });

  /// Guest orders, waiter accepts, ticket prints. The state every test below
  /// starts from.
  async function orderWithKitchen(): Promise<string> {
    const created = await guestOrders();
    const orderId = created.body.id as string;

    await request(server())
      .post(`/orders/${orderId}/accept`)
      .set('Authorization', `Bearer ${waiterToken}`)
      .expect(201);
    await autoPrint.flush(orderId);

    const order = await reload(orderId);
    expect(order.orderStatus).toBe('SENT_TO_KITCHEN');
    return orderId;
  }

  it('appends the new dish to the live order rather than opening a second one', async () => {
    const orderId = await orderWithKitchen();

    const second = await guestOrders();

    expect(second.body.id).toBe(orderId);
    expect((await reload(orderId)).items).toHaveLength(2);
  });

  it('leaves the new dish unaccepted', async () => {
    const orderId = await orderWithKitchen();
    await guestOrders();

    const order = await reload(orderId);
    expect(order.items[0].lockedAt).not.toBeNull();
    expect(order.items[1].lockedAt).toBeNull();
  });

  it('does not print the new dish before a waiter accepts it', async () => {
    const orderId = await orderWithKitchen();
    await guestOrders();

    await autoPrint.flush(orderId);

    const order = await reload(orderId);
    expect(order.items[1].printedAt).toBeNull();
  });

  it('keeps the order SENT_TO_KITCHEN — the first half really is sent', async () => {
    const orderId = await orderWithKitchen();
    await guestOrders();

    expect((await reload(orderId)).orderStatus).toBe('SENT_TO_KITCHEN');
  });

  it('prints the new dish once the waiter accepts it', async () => {
    const orderId = await orderWithKitchen();
    const firstPrint = (await reload(orderId)).items[0].printedAt;
    await guestOrders();

    await request(server())
      .post(`/orders/${orderId}/accept-items`)
      .set('Authorization', `Bearer ${waiterToken}`)
      .expect(201);
    await autoPrint.flush(orderId);

    const order = await reload(orderId);
    expect(order.items[1].lockedAt).not.toBeNull();
    expect(order.items[1].printedAt).not.toBeNull();
    // And the first dish was not sent to the kitchen a second time.
    expect(order.items[0].printedAt?.getTime()).toBe(firstPrint?.getTime());
  });

  it('accepts several waiting dishes in one press', async () => {
    const orderId = await orderWithKitchen();
    await guestOrders();
    await guestOrders(2);

    await request(server())
      .post(`/orders/${orderId}/accept-items`)
      .set('Authorization', `Bearer ${waiterToken}`)
      .expect(201);

    const order = await reload(orderId);
    expect(order.items).toHaveLength(3);
    expect(order.items.every((item) => item.lockedAt !== null)).toBe(true);
  });

  it('refuses when there is nothing waiting', async () => {
    const orderId = await orderWithKitchen();

    await request(server())
      .post(`/orders/${orderId}/accept-items`)
      .set('Authorization', `Bearer ${waiterToken}`)
      .expect(400);
  });

  it('a dish the waiter adds themselves goes straight to the kitchen', async () => {
    // Staff are the ones who would otherwise confirm it, so asking them to
    // confirm their own tap would be a step for nothing.
    const orderId = await orderWithKitchen();

    await request(server())
      .post(`/orders/${orderId}/items`)
      .set('Authorization', `Bearer ${waiterToken}`)
      .send({ itemType: 'DISH', dishId: world.dishId, quantity: 1 })
      .expect(201);

    const order = await reload(orderId);
    expect(order.items[1].lockedAt).not.toBeNull();

    await autoPrint.flush(orderId);
    expect((await reload(orderId)).items[1].printedAt).not.toBeNull();
  });

  it('the sweep does not keep re-picking an order with items still waiting', async () => {
    // The stranded-ticket sweep looks for unprinted items. Without the
    // acceptance clause it would find the guest's dish every two minutes and
    // try to print it forever.
    const orderId = await orderWithKitchen();
    await guestOrders();

    const stranded = await fixture.prisma.order.findMany({
      where: {
        orderStatus: { in: ['OPEN', 'SENT_TO_KITCHEN', 'COOKING', 'READY'] },
        items: { some: { printedAt: null, lockedAt: { not: null } } },
      },
      select: { id: true },
    });

    expect(stranded.map((o) => o.id)).not.toContain(orderId);
  });

  it('a brand-new guest order still needs the whole order accepted', async () => {
    // The follow-up rule must not have quietly replaced the first-order rule.
    const created = await guestOrders();
    const orderId = created.body.id as string;

    await autoPrint.flush(orderId);
    let order = await reload(orderId);
    expect(order.orderStatus).toBe('PENDING');
    expect(order.items[0].printedAt).toBeNull();

    await request(server())
      .post(`/orders/${orderId}/accept`)
      .set('Authorization', `Bearer ${waiterToken}`)
      .expect(201);
    await autoPrint.flush(orderId);

    order = await reload(orderId);
    expect(order.orderStatus).toBe('SENT_TO_KITCHEN');
    expect(order.items[0].printedAt).not.toBeNull();
  });

  it('a cashier can accept the waiting items too', async () => {
    // The console shows the same button; the guard only narrows waiters to
    // their own tables, and a cashier is not a waiter.
    const orderId = await orderWithKitchen();
    await guestOrders();

    await request(server())
      .post(`/orders/${orderId}/accept-items`)
      .set('Authorization', `Bearer ${fixture.tokenFor(world.cashierCtx)}`)
      .expect(201);

    const order = await reload(orderId);
    expect(order.items.every((item) => item.lockedAt !== null)).toBe(true);
  });

  /// Карточка стола на этаже. Пуш о дозаказе приходит один раз, и официант,
  /// который был занят, в другом зале или только что открыл приложение, его
  /// не увидит — значит на карточке должно быть видно и без пуша.
  const tableCard = async () => {
    const response = await request(server())
      .get('/tables/tables')
      .set('Authorization', `Bearer ${waiterToken}`)
      .expect(200);
    const tables = response.body as {
      id: string;
      status: string;
      pendingOrdersCount: number;
    }[];
    return tables.find((t) => t.id === world.assignedTableId)!;
  };

  it('the table card shows the follow-up waiting, though the order is sent', async () => {
    await orderWithKitchen();
    expect((await tableCard()).pendingOrdersCount).toBe(0);

    await guestOrders();

    expect((await tableCard()).pendingOrdersCount).toBe(1);
  });

  it('the table card goes quiet once the waiter accepts the follow-up', async () => {
    const orderId = await orderWithKitchen();
    await guestOrders();

    await request(server())
      .post(`/orders/${orderId}/accept-items`)
      .set('Authorization', `Bearer ${waiterToken}`)
      .expect(201);

    expect((await tableCard()).pendingOrdersCount).toBe(0);
  });

  it('a dish the waiter added themselves leaves the card quiet', async () => {
    // Иначе официант звал бы сам себя каждый раз, когда что-то добавил.
    const orderId = await orderWithKitchen();

    await request(server())
      .post(`/orders/${orderId}/items`)
      .set('Authorization', `Bearer ${waiterToken}`)
      .send({ itemType: 'DISH', dishId: world.dishId, quantity: 1 })
      .expect(201);

    expect((await tableCard()).pendingOrdersCount).toBe(0);
  });

  it('turns down the waiting items without troubling a cashier', async () => {
    // Кнопка рядом с «отправить на кухню»: гость ткнул не туда, официант
    // снимает строку сам. Печати не было, в счёт она не попала — решать про
    // деньги некому и незачем.
    const orderId = await orderWithKitchen();
    const alone = (await reload(orderId)).total.toString();
    await guestOrders();
    expect((await reload(orderId)).total.toString()).not.toBe(alone);

    await request(server())
      .post(`/orders/${orderId}/reject-items`)
      .set('Authorization', `Bearer ${waiterToken}`)
      .expect(201);

    const order = await reload(orderId);
    expect(order.items[1].cancelledAt).not.toBeNull();
    expect(order.items[1].chargeGuest).toBe(false);
    expect(order.items[1].printedAt).toBeNull();
    // Кухня своего заказа не теряет.
    expect(order.orderStatus).toBe('SENT_TO_KITCHEN');
    expect(order.items[0].cancelledAt).toBeNull();
    // И снятое с гостя не берут — счёт вернулся к тому, что кухня готовит.
    expect(order.total.toString()).toBe(alone);
  });

  it('the table card goes quiet once the follow-up is turned down', async () => {
    const orderId = await orderWithKitchen();
    await guestOrders();
    expect((await tableCard()).pendingOrdersCount).toBe(1);

    await request(server())
      .post(`/orders/${orderId}/reject-items`)
      .set('Authorization', `Bearer ${waiterToken}`)
      .expect(201);

    expect((await tableCard()).pendingOrdersCount).toBe(0);
  });

  it('a first order turned down whole cancels the order and frees the table', async () => {
    // Иначе на этаже осталась бы пустая строчка: платить не за что, кухне
    // нечего готовить, а стол числится занятым.
    const created = await guestOrders();
    const orderId = created.body.id as string;

    await request(server())
      .post(`/orders/${orderId}/reject-items`)
      .set('Authorization', `Bearer ${waiterToken}`)
      .expect(201);

    const order = await reload(orderId);
    expect(order.orderStatus).toBe('CANCELLED');

    const card = await tableCard();
    expect(card.pendingOrdersCount).toBe(0);
    expect(card.status).toBe('FREE');
  });

  it('turns down one of the two the guest ordered and sends the other', async () => {
    // Официант подошёл уточнить, гость попросил убрать одно блюдо. Второе
    // должно уехать на кухню как ни в чём не бывало.
    const orderId = await orderWithKitchen();
    await guestOrders();
    await guestOrders();
    const waiting = (await reload(orderId)).items.filter(
      (item) => item.lockedAt === null,
    );
    expect(waiting).toHaveLength(2);

    await request(server())
      .post(`/orders/${orderId}/reject-items`)
      .set('Authorization', `Bearer ${waiterToken}`)
      .send({ itemIds: [waiting[0].id] })
      .expect(201);

    const order = await reload(orderId);
    expect(order.items.find((i) => i.id === waiting[0].id)!.cancelledAt).not.toBeNull();
    const kept = order.items.find((i) => i.id === waiting[1].id)!;
    expect(kept.cancelledAt).toBeNull();
    expect(kept.lockedAt).toBeNull();
    // Стол всё ещё зовёт — второе блюдо ждёт отправки.
    expect((await tableCard()).pendingOrdersCount).toBe(1);

    await request(server())
      .post(`/orders/${orderId}/accept-items`)
      .set('Authorization', `Bearer ${waiterToken}`)
      .expect(201);
    await autoPrint.flush(orderId);

    const sent = await reload(orderId);
    expect(sent.items.find((i) => i.id === waiting[1].id)!.printedAt).not.toBeNull();
    // А снятое не печатается и после общего «отправить».
    expect(sent.items.find((i) => i.id === waiting[0].id)!.printedAt).toBeNull();
  });

  it('refuses an item that is not waiting rather than quietly skipping it', async () => {
    // Иначе официант уходит от стола уверенный, что блюдо снято.
    const orderId = await orderWithKitchen();
    await guestOrders();
    const alreadySent = (await reload(orderId)).items[0];

    await request(server())
      .post(`/orders/${orderId}/reject-items`)
      .set('Authorization', `Bearer ${waiterToken}`)
      .send({ itemIds: [alreadySent.id] })
      .expect(400);

    expect((await reload(orderId)).items[0].cancelledAt).toBeNull();
  });

  it('refuses when there is nothing waiting to turn down', async () => {
    const orderId = await orderWithKitchen();

    await request(server())
      .post(`/orders/${orderId}/reject-items`)
      .set('Authorization', `Bearer ${waiterToken}`)
      .expect(400);
  });

  it('a waiter cannot turn down items at a table that is not theirs', async () => {
    const created = await request(server())
      .post('/public/orders')
      .send({
        tableId: world.otherTableId,
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
      })
      .expect(201);

    await request(server())
      .post(`/orders/${created.body.id as string}/reject-items`)
      .set('Authorization', `Bearer ${waiterToken}`)
      .expect(403);
  });

  it('a waiter cannot accept items at a table that is not theirs', async () => {
    const created = await request(server())
      .post('/public/orders')
      .send({
        tableId: world.otherTableId,
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
      })
      .expect(201);
    const orderId = created.body.id as string;

    await request(server())
      .post(`/orders/${orderId}/accept-items`)
      .set('Authorization', `Bearer ${waiterToken}`)
      .expect(403);
  });
});

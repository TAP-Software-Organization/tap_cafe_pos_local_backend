import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// Area 00 of qa/00-17: the walks that cross areas.
///
/// Every area passes in isolation, which is not the same as the product working.
/// These follow one guest from a free table to a closed shift and assert the
/// state at every hop — the floor, the kitchen, the money and the till moving
/// together is exactly what per-area tests cannot see.
describe('end to end', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let cashier: string;
  let waiter: string;
  let cook: string;

  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    cashier = fixture.tokenFor(world.cashierCtx);
    waiter = fixture.tokenFor(world.waiterCtx);
    cook = fixture.tokenFor(world.kitchenCtx);
  });

  const server = () => fixture.app.getHttpServer();
  const as = (token: string) => (req: request.Test) => req.set('Authorization', `Bearer ${token}`);

  const dish = (quantity = 1) => ({ itemType: 'DISH', dishId: world.dishId, quantity });

  const openOrder = async (body: Record<string, unknown>) => {
    const res = await as(cashier)(request(server()).post('/orders')).send(body).expect(201);
    return res.body as { id: string; total: string; orderNumber: number; orderStatus: string };
  };

  const reload = (id: string) =>
    fixture.prisma.order.findUniqueOrThrow({
      where: { id },
      include: { items: true, payments: true },
    });

  const tableStatus = async (tableId: string) =>
    (await fixture.prisma.diningTable.findUniqueOrThrow({ where: { id: tableId } })).status;

  const queue = async () => {
    const res = await as(cook)(request(server()).get('/kitchen/queue')).expect(200);
    return res.body as { id: string; items: { id: string; nameSnapshot: string }[] }[];
  };

  const setKitchenStatus = (itemId: string, status: string) =>
    as(cook)(request(server()).patch(`/kitchen/items/${itemId}/status`)).send({ status });

  const closeShift = () =>
    as(cashier)(request(server()).post('/shifts/close')).send({ closingCash: 1000 });

  it('walks a table from free to a closed shift', async () => {
    expect(await tableStatus(world.assignedTableId)).toBe('FREE');

    // ---- the guest sits down and orders ----
    const order = await openOrder({
      orderType: 'DINE_IN',
      tableId: world.assignedTableId,
      items: [dish(2)],
    });
    expect(order.orderNumber).toBe(1);
    expect(await tableStatus(world.assignedTableId)).toBe('OCCUPIED');

    // ---- the kitchen hears about it ----
    await as(cashier)(request(server()).post(`/orders/${order.id}/send-to-kitchen`)).expect(201);
    const tickets = await queue();
    expect(tickets).toHaveLength(1);
    expect(tickets[0].items[0].nameSnapshot).toBe('Latte');

    // ---- and cooks it ----
    const line = tickets[0].items[0].id;
    await setKitchenStatus(line, 'COOKING').expect(200);
    await setKitchenStatus(line, 'READY').expect(200);

    // ---- the waiter serves it ----
    await as(waiter)(request(server()).patch(`/orders/${order.id}/items/${line}/served`))
      .send({ served: true })
      .expect(200);

    // ---- the guest asks for the bill ----
    await as(cashier)(request(server()).post(`/orders/${order.id}/bill`)).expect(201);
    const billed = await reload(order.id);
    expect(billed.billRequestedAt).not.toBeNull();
    expect(Number(billed.billAmount)).toBe(Number(order.total));

    // ---- and pays ----
    await as(cashier)(request(server()).post(`/orders/${order.id}/payments`))
      .send({ type: 'CASH', amount: Number(order.total) })
      .expect(201);

    // ---- everything settles ----
    const closed = await reload(order.id);
    expect(closed.orderStatus).toBe('CLOSED');
    expect(Number(closed.amountPaid)).toBe(Number(order.total));
    expect(await tableStatus(world.assignedTableId)).toBe('FREE');

    // ---- and the till can be counted, which it could not with the order live ----
    await closeShift().expect(201);
  });

  it('follows a guest who keeps changing their mind', async () => {
    // One order, not three: a second basket on the same table is added to the
    // live order. Returning a fresh one and dropping it lost real money once.
    const order = await openOrder({
      orderType: 'DINE_IN',
      tableId: world.assignedTableId,
      items: [dish(1)],
    });
    await as(cashier)(request(server()).post(`/orders/${order.id}/send-to-kitchen`)).expect(201);

    // ---- they order again on the same table ----
    const second = await openOrder({
      orderType: 'DINE_IN',
      tableId: world.assignedTableId,
      items: [dish(1), { itemType: 'DISH', dishId: world.altDishId, quantity: 1 }],
    });
    expect(second.id).toBe(order.id);

    const withRounds = await reload(order.id);
    expect(withRounds.items).toHaveLength(3);
    expect(new Set(withRounds.items.map((i) => i.roundNumber))).toEqual(new Set([1, 2]));

    // ---- then send one dish back: the waiter asks, the cashier settles ----
    const sentBack = withRounds.items.find((i) => i.roundNumber === 2)!;
    await as(waiter)(
      request(server()).post(`/orders/${order.id}/items/${sentBack.id}/cancel-request`),
    )
      .send({ reason: 'GUEST_CHANGED_MIND', note: 'Myhman başga zat isledi' })
      .expect(201);

    const asked = await reload(order.id);
    expect(asked.items.find((i) => i.id === sentBack.id)!.cancelRequestedAt).not.toBeNull();
    // Убранное официантом блюдо уходит со счёта сразу (6 дек 2026);
    // кассир лишь подтверждает «не брать с гостя».
    expect(Number(asked.total)).toBeLessThan(Number(withRounds.total));

    await as(cashier)(request(server()).post(`/orders/${order.id}/items/${sentBack.id}/cancel`))
      .send({ chargeGuest: false })
      .expect(201);

    const afterRefusal = await reload(order.id);
    const cancelled = afterRefusal.items.find((i) => i.id === sentBack.id)!;
    expect(cancelled.cancelledAt).not.toBeNull();
    expect(cancelled.cancelReason).toBe('GUEST_CHANGED_MIND');
    expect(cancelled.chargeGuest).toBe(false);
    // The line keeps its price — chargeGuest is what decides whether the guest
    // pays for it — so the thing to check is what is now owed.
    expect(Number(afterRefusal.total)).toBe(
      Number(withRounds.total) - Number(cancelled.totalPrice),
    );

    // ---- the bill is what is left, and it is paid in two goes ----
    await as(cashier)(request(server()).post(`/orders/${order.id}/bill`)).expect(201);
    const owed = Number((await reload(order.id)).total);
    expect(owed).toBeGreaterThan(0);

    const half = Math.round((owed / 2) * 100) / 100;
    await as(cashier)(request(server()).post(`/orders/${order.id}/payments`))
      .send({ type: 'CASH', amount: half })
      .expect(201);
    expect((await reload(order.id)).orderStatus).not.toBe('CLOSED');

    await as(cashier)(request(server()).post(`/orders/${order.id}/payments`))
      .send({ type: 'CARD', amount: Math.round((owed - half) * 100) / 100 })
      .expect(201);

    const settled = await reload(order.id);
    expect(settled.orderStatus).toBe('CLOSED');
    expect(settled.payments).toHaveLength(2);
    expect(Number(settled.amountPaid)).toBe(owed);
    expect(await tableStatus(world.assignedTableId)).toBe('FREE');
  });

  it('walks a takeaway order without touching the floor', async () => {
    // A counter sale has no table, and the floor must not move for it — the
    // kind of thing that only shows up when the whole walk runs.
    const before = await tableStatus(world.assignedTableId);

    const order = await openOrder({
      orderType: 'TAKEAWAY',
      customerName: 'Merdan',
      customerPhone: '+99365123456',
      items: [dish(1)],
    });
    expect(order.orderStatus).toBe('OPEN');

    await as(cashier)(request(server()).post(`/orders/${order.id}/send-to-kitchen`)).expect(201);
    const line = (await queue())[0].items[0].id;
    await setKitchenStatus(line, 'READY').expect(200);

    await as(cashier)(request(server()).post(`/orders/${order.id}/payments`))
      .send({ type: 'CASH', amount: Number(order.total) })
      .expect(201);

    const closed = await reload(order.id);
    expect(closed.orderStatus).toBe('CLOSED');
    expect(closed.tableId).toBeNull();
    expect(await tableStatus(world.assignedTableId)).toBe(before);

    await closeShift().expect(201);
  });
});

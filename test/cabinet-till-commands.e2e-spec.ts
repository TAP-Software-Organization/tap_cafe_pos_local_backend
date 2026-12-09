import { randomUUID } from 'crypto';
import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';
import { COMMAND_EVENT, RemoteCommandExecutor } from '../src/modules/remote-commands/remote-command.executor';

/// Заказ целиком из кабинета (9 дек 2026, бокс 1.1.23): Расул — «сделай
/// точно как на кассе, даже пробитие заказов». Каждая команда идёт тем же
/// сервисом кассы с теми же DTO и правами; здесь — что она делает, что
/// отвечает без права, без смены, на закрытом заказе, и что повтор той же
/// команды (облако не дождалось ответа) не делает дело второй раз.
describe('команды кабинета «как на кассе» (бокс 1.1.23)', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let cashier: string;
  let exec: RemoteCommandExecutor;

  beforeAll(async () => {
    await fixture.start();
    exec = fixture.app.get(RemoteCommandExecutor);
  });
  afterAll(() => fixture.stop());

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    cashier = fixture.tokenFor(world.cashierCtx);
  });

  const server = () => fixture.app.getHttpServer();
  const as = () => ({ Authorization: `Bearer ${cashier}` });
  const db = () => fixture.prisma;

  const cmd = (kind: string, payload: Record<string, unknown>, actorUserId = world.cashierCtx.userId) => ({
    id: randomUUID(),
    kind,
    orderId: (payload.orderId as string) ?? null,
    payload,
    actorUserId,
    actorName: 'Rasul (cabinet)',
  });

  const dish = (quantity = 1, extra: Record<string, unknown> = {}) => ({ itemType: 'DISH', dishId: world.dishId, quantity, ...extra });

  /// Заказ, заведённый на кассе обычным путём.
  const tillOrder = async (body: Record<string, unknown> = { orderType: 'DINE_IN', tableId: world.assignedTableId, items: [dish(2)] }) =>
    (await request(server()).post('/orders').set(as()).send(body).expect(201)).body;

  const closeShift = () => db().shift.update({ where: { id: world.shiftId }, data: { status: 'CLOSED', closedAt: new Date() } });
  const closeOrder = (id: string) => db().order.update({ where: { id }, data: { orderStatus: 'CLOSED', closedAt: new Date() } });

  describe('order.create — новый заказ', () => {
    it('заводит заказ кодом кассы: стол, допы, комментарий; журнал — «Кабинет»; повтор не заводит второй', async () => {
      const c = cmd('order.create', {
        orderType: 'DINE_IN',
        tableId: world.assignedTableId,
        guestsCount: 3,
        note: 'без лука',
        items: [dish(2, { extraIds: [world.extraId], note: 'острее' })],
      });
      const first = await exec.run(c);
      expect(first).toMatchObject({ ok: true, result: { orderStatus: expect.any(String) } });
      const orderId = first.result!.orderId as string;
      expect(first.result!.orderNumber).toEqual(expect.any(Number));

      const o = await db().order.findUniqueOrThrow({ where: { id: orderId }, include: { items: { include: { extras: true } } } });
      expect(o).toMatchObject({ orderType: 'DINE_IN', tableId: world.assignedTableId, guestsCount: 3, note: 'без лука' });
      expect(o.items).toHaveLength(1);
      expect(o.items[0]).toMatchObject({ quantity: 2, note: 'острее' });
      expect(o.items[0].extras).toHaveLength(1);
      // Касса со своим расчётом: 2 × (10 + 3).
      expect(Number(o.subtotal)).toBe(26);

      const opened = await db().orderEvent.findFirst({ where: { orderId, device: 'cabinet', action: { not: COMMAND_EVENT } } });
      expect(opened).toMatchObject({ actorUserId: world.cashierCtx.userId });
      expect(await db().orderEvent.findUnique({ where: { id: c.id } })).toMatchObject({ action: COMMAND_EVENT, orderId });

      expect(await exec.run(c)).toEqual(first);
      expect(await db().order.count({ where: { branchId: world.branchId } })).toBe(1);
    });

    it('доставка и «Персонал» без стола; стол занят — блюда ложатся на открытый счёт, как на кассе', async () => {
      const del = await exec.run(cmd('order.create', { orderType: 'DELIVERY', deliveryAddress: 'Ашхабад, Огузхан 12', customerPhone: '+99365000000', deliveryFee: 15, items: [dish()] }));
      expect(del).toMatchObject({ ok: true });
      expect(await db().order.findUniqueOrThrow({ where: { id: del.result!.orderId as string } })).toMatchObject({ orderType: 'DELIVERY', deliveryAddress: 'Ашхабад, Огузхан 12' });

      const staff = await exec.run(cmd('order.create', { orderType: 'STAFF', items: [dish()] }));
      expect(staff).toMatchObject({ ok: true });

      const open = await tillOrder();
      const onTop = await exec.run(cmd('order.create', { orderType: 'DINE_IN', tableId: world.assignedTableId, items: [dish(1)] }));
      expect(onTop).toMatchObject({ ok: true, result: { orderId: open.id } });
      expect(await db().orderItem.count({ where: { orderId: open.id } })).toBe(2);
    });

    it('нет смены — NO_SHIFT, нет права — FORBIDDEN, и ничего не заведено', async () => {
      const forbidden = await exec.run(cmd('order.create', { orderType: 'TAKEAWAY', items: [dish()] }, world.kitchenCtx.userId));
      expect(forbidden).toMatchObject({ ok: false, errorCode: 'FORBIDDEN' });
      await closeShift();
      const noShift = await exec.run(cmd('order.create', { orderType: 'TAKEAWAY', items: [dish()] }));
      expect(noShift).toMatchObject({ ok: false, errorCode: 'NO_SHIFT' });
      expect(await db().order.count()).toBe(0);
    });

    it('порция обязательна там, где блюдо продаётся порциями — отказ словами кассы', async () => {
      const v = await db().dishVariant.create({ data: { dishId: world.dishId, nameEn: 'Large', priceDelta: 5 } });
      const without = await exec.run(cmd('order.create', { orderType: 'TAKEAWAY', items: [dish()] }));
      expect(without.ok).toBe(false);
      const withV = await exec.run(cmd('order.create', { orderType: 'TAKEAWAY', items: [dish(1, { variantId: v.id })] }));
      expect(withV).toMatchObject({ ok: true });
    });
  });

  describe('блюда в заказе', () => {
    it('дописать, изменить количество и комментарий, убрать неотправленное, отправить на кухню', async () => {
      const o = await tillOrder({ orderType: 'TAKEAWAY', items: [dish(1)] });
      const add = cmd('order.add_items', { orderId: o.id, items: [{ itemType: 'DISH', dishId: world.altDishId, quantity: 1 }] });
      expect(await exec.run(add)).toMatchObject({ ok: true });
      expect(await exec.run(add)).toMatchObject({ ok: true });
      expect(await db().orderItem.count({ where: { orderId: o.id } })).toBe(2);

      const first = o.items[0];
      expect(await exec.run(cmd('item.update', { orderId: o.id, itemId: first.id, quantity: 3, note: 'с собой вилки' }))).toMatchObject({ ok: true });
      expect(await db().orderItem.findUniqueOrThrow({ where: { id: first.id } })).toMatchObject({ quantity: 3, note: 'с собой вилки' });

      const alt = await db().orderItem.findFirstOrThrow({ where: { orderId: o.id, dishId: world.altDishId } });
      expect(await exec.run(cmd('item.remove', { orderId: o.id, itemId: alt.id }))).toMatchObject({ ok: true });
      expect(await db().orderItem.findUnique({ where: { id: alt.id } })).toBeNull();

      expect(await exec.run(cmd('order.send_to_kitchen', { orderId: o.id }))).toMatchObject({ ok: true });
      expect((await db().order.findUniqueOrThrow({ where: { id: o.id } })).sentAt).not.toBeNull();
    });

    it('в закрытый заказ не дописать — отказ кассы, а не падение; без права — FORBIDDEN', async () => {
      const o = await tillOrder();
      expect(await exec.run(cmd('order.add_items', { orderId: o.id, items: [dish()] }, world.kitchenCtx.userId))).toMatchObject({ ok: false, errorCode: 'FORBIDDEN' });
      await closeOrder(o.id);
      const out = await exec.run(cmd('order.add_items', { orderId: o.id, items: [dish()] }));
      expect(out.ok).toBe(false);
      expect(out.errorCode).not.toBe('BOX_ERROR');
      expect(await db().orderItem.count({ where: { orderId: o.id } })).toBe(1);
    });

    it('отметить блюдо поданным и заказ выданным', async () => {
      const o = await tillOrder({ orderType: 'TAKEAWAY', items: [dish(1)] });
      await exec.run(cmd('order.send_to_kitchen', { orderId: o.id }));
      expect(await exec.run(cmd('item.served', { orderId: o.id, itemId: o.items[0].id, served: true }))).toMatchObject({ ok: true });
      expect((await db().orderItem.findUniqueOrThrow({ where: { id: o.items[0].id } })).served).toBe(true);
      expect(await exec.run(cmd('order.served', { orderId: o.id }))).toMatchObject({ ok: true });
    });
  });

  describe('payment.capture — пробитие', () => {
    it('наличные со сдачей, потом карта на остаток — заказ закрыт; повтор не берёт деньги второй раз', async () => {
      const o = await tillOrder(); // 2 × 10 = 20
      const cash = cmd('payment.capture', { orderId: o.id, type: 'CASH', amount: 12, givenAmount: 15 });
      const first = await exec.run(cash);
      expect(first).toMatchObject({ ok: true, result: { amountPaid: 12, change: 3 } });
      expect(await exec.run(cash)).toEqual(first);
      expect(await db().orderPayment.count({ where: { orderId: o.id } })).toBe(1);

      const card = await exec.run(cmd('payment.capture', { orderId: o.id, type: 'CARD', amount: 8, cardLastFour: '4242' }));
      expect(card).toMatchObject({ ok: true, result: { orderStatus: 'CLOSED', amountPaid: 20 } });
      const pays = await db().orderPayment.findMany({ where: { orderId: o.id }, orderBy: { createdAt: 'asc' } });
      expect(pays.map((p) => [p.type, Number(p.amount)])).toEqual([['CASH', 12], ['CARD', 8]]);
      expect(pays.every((p) => p.shiftId === world.shiftId)).toBe(true);
    });

    it('больше долга — отказ кассы; закрытый — отказ; нет смены — NO_SHIFT; нет права — FORBIDDEN', async () => {
      const o = await tillOrder();
      const over = await exec.run(cmd('payment.capture', { orderId: o.id, type: 'CARD', amount: 50 }));
      expect(over).toMatchObject({ ok: false, errorCode: 'REFUSED' });
      expect(over.error).toMatch(/owed/);

      expect(await exec.run(cmd('payment.capture', { orderId: o.id, type: 'CASH', amount: 5 }, world.kitchenCtx.userId))).toMatchObject({ ok: false, errorCode: 'FORBIDDEN' });

      await closeShift();
      expect(await exec.run(cmd('payment.capture', { orderId: o.id, type: 'CASH', amount: 5 }))).toMatchObject({ ok: false, errorCode: 'NO_SHIFT' });

      const closed = await db().order.create({
        data: { tenantId: world.tenantId, branchId: world.branchId, orderNumber: 99, orderType: 'TAKEAWAY', orderStatus: 'CLOSED', total: 10 },
      });
      await db().shift.update({ where: { id: world.shiftId }, data: { status: 'OPEN', closedAt: null } });
      expect(await exec.run(cmd('payment.capture', { orderId: closed.id, type: 'CASH', amount: 5 }))).toMatchObject({ ok: false, errorCode: 'REFUSED' });
      expect(await db().orderPayment.count()).toBe(0);
    });
  });

  describe('перенос, объединение, разделение, данные, тип', () => {
    it('объединяет «с собой» в другой «с собой» (бокс 1.1.20) — ответ ведёт на тот, в который влили', async () => {
      const a = await tillOrder({ orderType: 'TAKEAWAY', items: [dish(1)] });
      const b = await tillOrder({ orderType: 'TAKEAWAY', items: [{ itemType: 'DISH', dishId: world.altDishId, quantity: 1 }] });
      const c = cmd('order.merge', { orderId: a.id, targetOrderId: b.id });
      const out = await exec.run(c);
      expect(out).toMatchObject({ ok: true, result: { orderId: b.id, mergedFrom: a.id } });
      expect((await db().order.findUniqueOrThrow({ where: { id: a.id } })).orderStatus).toBe('CANCELLED');
      expect(await db().orderItem.count({ where: { orderId: b.id, cancelledAt: null } })).toBe(2);
      expect(await exec.run(c)).toEqual(out);
    });

    it('разделяет счёт стола: часть строк — в новый заказ', async () => {
      const o = await tillOrder();
      const out = await exec.run(cmd('order.split', { orderId: o.id, lines: [{ itemId: o.items[0].id, quantity: 1 }] }));
      expect(out).toMatchObject({ ok: true, result: { orderId: o.id, newOrderId: expect.any(String) } });
      expect(await db().orderItem.count({ where: { orderId: out.result!.newOrderId as string } })).toBe(1);
    });

    it('правит телефон, адрес и комментарий доставки; переводит «с собой» в доставку', async () => {
      const del = await tillOrder({ orderType: 'DELIVERY', deliveryAddress: 'Старый адрес', items: [dish()] });
      expect(await exec.run(cmd('order.details', { orderId: del.id, deliveryAddress: 'Новый адрес', customerPhone: '+99365111111', note: 'домофон 12' }))).toMatchObject({ ok: true });
      expect(await db().order.findUniqueOrThrow({ where: { id: del.id } })).toMatchObject({ deliveryAddress: 'Новый адрес', customerPhone: '+99365111111', note: 'домофон 12' });

      const tk = await tillOrder({ orderType: 'TAKEAWAY', items: [dish()] });
      expect(await exec.run(cmd('order.change_type', { orderId: tk.id, orderType: 'DELIVERY', deliveryAddress: 'Ашхабад' }))).toMatchObject({ ok: true });
      expect((await db().order.findUniqueOrThrow({ where: { id: tk.id } })).orderType).toBe('DELIVERY');
    });

    it('счёт на часть строк (bill picker кассы)', async () => {
      const o = await tillOrder();
      expect(await exec.run(cmd('order.print_bill', { orderId: o.id, lines: [{ itemId: o.items[0].id, quantity: 1 }] }))).toMatchObject({ ok: true, result: { printed: true } });
      expect((await db().order.findUniqueOrThrow({ where: { id: o.id } })).billRequestedAt).not.toBeNull();
    });
  });

  describe('доставка: курьер и «доставлен»', () => {
    it('назначает курьера и снимает его; без права delivery.assign — FORBIDDEN', async () => {
      const user = await db().user.create({ data: { tenantId: world.tenantId, phone: '+99365000009', username: 'Merdan' } });
      const courier = await db().courier.create({ data: { userId: user.id, branchId: world.branchId, vehicleType: 'BIKE', isActive: true } });
      const del = await tillOrder({ orderType: 'DELIVERY', deliveryAddress: 'Ашхабад', items: [dish()] });
      await exec.run(cmd('order.send_to_kitchen', { orderId: del.id }));

      expect(await exec.run(cmd('order.assign_courier', { orderId: del.id, courierId: courier.id }, world.kitchenCtx.userId))).toMatchObject({ ok: false, errorCode: 'FORBIDDEN' });
      expect(await exec.run(cmd('order.assign_courier', { orderId: del.id, courierId: courier.id }))).toMatchObject({ ok: true });
      expect((await db().delivery.findFirstOrThrow({ where: { orderId: del.id } })).courierId).toBe(courier.id);
      expect(await exec.run(cmd('order.unassign_courier', { orderId: del.id }))).toMatchObject({ ok: true });
    });
  });

  it('неизвестный старому боксу вид — BAD_COMMAND, а не падение', async () => {
    const o = await tillOrder();
    expect(await exec.run({ ...cmd('order.cancel', { orderId: o.id }), kind: 'order.teleport' })).toMatchObject({ ok: false, errorCode: 'BAD_COMMAND' });
  });
});

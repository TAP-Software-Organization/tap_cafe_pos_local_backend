import { randomUUID } from 'crypto';
import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';
import type { RequestContext } from '../src/common/types/request-context';
import { RemoteCommandExecutor } from '../src/modules/remote-commands/remote-command.executor';

/// «В кабинете всё, что на кассе» (9 дек 2026, бокс 1.1.24). Расул: «Мне
/// нужны все фичи, например как я могу добавить аванс в онлайн?»
///
/// Деньги ящика, смена, возвраты, «Еда вернулась» / «Клиент не взял», плата
/// за бронь, закрытие оплаченного, долги, столы — каждая команда идёт тем же
/// сервисом кассы с теми же DTO и правами. Здесь: что делает, что отвечает
/// без права, без смены, на закрытом, и что повтор не делает дело дважды.
describe('команды кабинета: всё, что на кассе (бокс 1.1.24)', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let cashier: string;
  let adminCtx: RequestContext;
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
    // Администратор филиала: права кассира и accounting.till_cash, как в жизни.
    const prisma = fixture.prisma;
    const role = await prisma.role.create({ data: { name: 'BRANCH_ADMIN', scope: 'BRANCH' } });
    const grants = await prisma.rolePermission.findMany({ where: { roleId: world.cashierCtx.roleId } });
    await prisma.rolePermission.createMany({ data: grants.map((g) => ({ roleId: role.id, permissionId: g.permissionId })) });
    const tillCash = await prisma.permission.create({ data: { name: 'accounting.till_cash', groupName: 'accounting' } });
    await prisma.rolePermission.create({ data: { roleId: role.id, permissionId: tillCash.id } });
    const user = await prisma.user.create({ data: { tenantId: world.tenantId, username: 'Rasul', phone: `+9936${Date.now() % 10000000}` } });
    await prisma.userRole.create({ data: { userId: user.id, roleId: role.id, branchId: world.branchId } });
    adminCtx = { ...world.cashierCtx, userId: user.id, roleId: role.id };
  });

  const server = () => fixture.app.getHttpServer();
  const as = () => ({ Authorization: `Bearer ${cashier}` });
  const db = () => fixture.prisma;
  const cmd = (kind: string, payload: Record<string, unknown>, actorUserId = adminCtx.userId) => ({
    id: randomUUID(),
    kind,
    orderId: (payload.orderId as string) ?? null,
    payload,
    actorUserId,
    actorName: 'Rasul (cabinet)',
  });
  const dish = (quantity = 1) => ({ itemType: 'DISH', dishId: world.dishId, quantity });
  const tillOrder = async (body: Record<string, unknown> = { orderType: 'TAKEAWAY', items: [dish(2)] }) =>
    (await request(server()).post('/orders').set(as()).send(body).expect(201)).body;
  const closeShift = () => db().shift.update({ where: { id: world.shiftId }, data: { status: 'CLOSED', closedAt: new Date() } });

  describe('деньги ящика', () => {
    it('аванс сотруднику: запись в открытой смене с id команды; повтор — та же запись', async () => {
      const c = cmd('cash.create', { type: 'SALARY_ADVANCE', amount: 150, comment: 'аванс до зарплаты', staffId: world.waiterCtx.userId });
      const first = await exec.run(c);
      expect(first).toMatchObject({ ok: true, result: { movementId: c.id, type: 'SALARY_ADVANCE', amount: 150 } });
      expect(await db().cashMovement.findUniqueOrThrow({ where: { id: c.id } })).toMatchObject({
        type: 'SALARY_ADVANCE',
        shiftId: world.shiftId,
        staffId: world.waiterCtx.userId,
        createdBy: adminCtx.userId,
      });
      expect(await exec.run(c)).toEqual(first);
      expect(await db().cashMovement.count()).toBe(1);
    });

    it('расход, внесение, изъятие; встречная запись исправляет, второй раз — отказ', async () => {
      for (const type of ['EXPENSE', 'CASH_IN', 'CASH_OUT']) {
        expect(await exec.run(cmd('cash.create', { type, amount: 20, comment: type }))).toMatchObject({ ok: true });
      }
      const exp = await db().cashMovement.findFirstOrThrow({ where: { type: 'EXPENSE' } });
      const rev = cmd('cash.reverse', { movementId: exp.id, comment: 'ошиблись суммой' });
      expect(await exec.run(rev)).toMatchObject({ ok: true, result: { movementId: rev.id, reversalOf: exp.id } });
      expect(await db().cashMovement.findUniqueOrThrow({ where: { id: rev.id } })).toMatchObject({ reversalOf: exp.id });
      const again = await exec.run(cmd('cash.reverse', { movementId: exp.id, comment: 'ещё раз' }));
      expect(again).toMatchObject({ ok: false, errorCode: 'CONFLICT' });
    });

    it('кассиру без accounting.till_cash — FORBIDDEN; без смены — NO_SHIFT; аванс без сотрудника — BAD_COMMAND', async () => {
      expect(await exec.run(cmd('cash.create', { type: 'EXPENSE', amount: 5, comment: 'x' }, world.cashierCtx.userId))).toMatchObject({ ok: false, errorCode: 'FORBIDDEN' });
      expect(await exec.run(cmd('cash.create', { type: 'SALARY_ADVANCE', amount: 5, comment: 'x' }))).toMatchObject({ ok: false, errorCode: 'BAD_COMMAND' });
      await closeShift();
      expect(await exec.run(cmd('cash.create', { type: 'EXPENSE', amount: 5, comment: 'x' }))).toMatchObject({ ok: false, errorCode: 'NO_SHIFT' });
      expect(await db().cashMovement.count()).toBe(0);
    });
  });

  describe('смена', () => {
    it('закрыть со сверкой наличных и терминала, открыть новую; вторая открытая — отказ', async () => {
      const o = await tillOrder();
      await request(server()).post(`/orders/${o.id}/payments`).set(as()).send({ type: 'CASH', amount: Number(o.total) }).expect(201);
      const shift = await db().shift.findUniqueOrThrow({ where: { id: world.shiftId } });
      const expectedCash = Number(shift.openingCash) + Number(o.total);

      const close = await exec.run(cmd('shift.close', { closingCash: expectedCash - 5, countedCard: 0, notes: 'пересчёт' }));
      expect(close).toMatchObject({ ok: true, result: { status: 'CLOSED', expectedCash, cashDifference: -5, cardDifference: 0 } });
      expect(await db().shift.findUniqueOrThrow({ where: { id: world.shiftId } })).toMatchObject({ status: 'CLOSED' });

      const open = cmd('shift.open', { openingCash: 100 });
      const opened = await exec.run(open);
      expect(opened).toMatchObject({ ok: true, result: { status: 'OPEN' } });
      expect(await exec.run(open)).toEqual(opened);
      expect(await exec.run(cmd('shift.open', { openingCash: 0 }))).toMatchObject({ ok: false, errorCode: 'CONFLICT' });
      expect(await db().shift.count({ where: { status: 'OPEN' } })).toBe(1);
    });

    it('смену с открытым заказом не закрыть — отказ кассы; без права — FORBIDDEN', async () => {
      await tillOrder();
      const out = await exec.run(cmd('shift.close', { closingCash: 0 }));
      expect(out.ok).toBe(false);
      expect(out.error).toMatch(/still open/);
      expect(await exec.run(cmd('shift.close', { closingCash: 0 }, world.kitchenCtx.userId))).toMatchObject({ ok: false, errorCode: 'FORBIDDEN' });
    });
  });

  describe('заказ: возврат, бронь, закрытие', () => {
    it('возврат части оплаты закрытого заказа; больше оплаченного — отказ; чужая оплата — NOT_FOUND', async () => {
      const o = await tillOrder();
      const pay = (await request(server()).post(`/orders/${o.id}/payments`).set(as()).send({ type: 'CASH', amount: Number(o.total) }).expect(201)).body;
      const paymentId = (pay.payments ?? []).find((p: any) => p.status === 'CAPTURED')?.id ?? (await db().orderPayment.findFirstOrThrow({ where: { orderId: o.id } })).id;
      const c = cmd('payment.refund', { orderId: o.id, paymentId, amount: 5, reason: 'остыло' });
      expect(await exec.run(c)).toMatchObject({ ok: true, result: { refunded: true } });
      expect(await exec.run(c)).toMatchObject({ ok: true });
      expect(await db().orderPayment.count({ where: { refundOf: paymentId } })).toBe(1);
      expect((await exec.run(cmd('payment.refund', { orderId: o.id, paymentId, amount: 9999, reason: 'x' }))).ok).toBe(false);
      expect(await exec.run(cmd('payment.refund', { orderId: o.id, paymentId: randomUUID(), reason: 'x' }))).toMatchObject({ ok: false, errorCode: 'NOT_FOUND' });
    });

    it('плата за бронь меняет итог; заказ, оплаченный целиком, закрывается без причины', async () => {
      const o = await tillOrder({ orderType: 'DINE_IN', tableId: world.assignedTableId, items: [dish(1)] });
      expect(await exec.run(cmd('order.booking_fee', { orderId: o.id, bookingFee: 30 }))).toMatchObject({ ok: true });
      const after = await db().order.findUniqueOrThrow({ where: { id: o.id } });
      expect(Number(after.bookingFee)).toBe(30);
      const short = await exec.run(cmd('order.close', { orderId: o.id }));
      expect(short.ok).toBe(false);
      await request(server()).post(`/orders/${o.id}/payments`).set(as()).send({ type: 'CARD', amount: Number(after.total) }).expect(201);
      const closed = await db().order.findUniqueOrThrow({ where: { id: o.id } });
      if (closed.orderStatus !== 'CLOSED') expect(await exec.run(cmd('order.close', { orderId: o.id }))).toMatchObject({ ok: true });
      expect((await db().order.findUniqueOrThrow({ where: { id: o.id } })).orderStatus).toBe('CLOSED');
    });

    it('без права на возврат — FORBIDDEN, без смены — NO_SHIFT', async () => {
      const o = await tillOrder();
      await request(server()).post(`/orders/${o.id}/payments`).set(as()).send({ type: 'CASH', amount: Number(o.total) }).expect(201);
      const p = await db().orderPayment.findFirstOrThrow({ where: { orderId: o.id } });
      expect(await exec.run(cmd('payment.refund', { orderId: o.id, paymentId: p.id, reason: 'x' }, world.kitchenCtx.userId))).toMatchObject({ ok: false, errorCode: 'FORBIDDEN' });
      await closeShift();
      expect(await exec.run(cmd('payment.refund', { orderId: o.id, paymentId: p.id, reason: 'x' }))).toMatchObject({ ok: false, errorCode: 'NO_SHIFT' });
    });
  });

  describe('доставка: «Клиент не взял» / «Еда вернулась»', () => {
    it('курьер оплатил, гость не взял — деньги курьеру назад, заказ отменён; повтор — тот же ответ', async () => {
      const o = await tillOrder({ orderType: 'DELIVERY', deliveryAddress: 'Ашхабад, Огузхан 12', items: [dish(3)] });
      await request(server()).post(`/orders/${o.id}/send-to-kitchen`).set(as()).expect(201);
      const user = await db().user.create({ data: { tenantId: world.tenantId, phone: '+99365000077', username: 'Kerim' } });
      const courier = await db().courier.create({ data: { userId: user.id, branchId: world.branchId, vehicleType: 'BIKE' } });
      expect(await exec.run(cmd('order.assign_courier', { orderId: o.id, courierId: courier.id }))).toMatchObject({ ok: true });
      const fresh = await db().order.findUniqueOrThrow({ where: { id: o.id } });
      const due = Number(fresh.total) - Number(fresh.deliveryFee);
      expect(await exec.run(cmd('payment.capture', { orderId: o.id, type: 'CASH', amount: due, givenAmount: due }))).toMatchObject({ ok: true });

      const c = cmd('order.courier_returned', { orderId: o.id, notTaken: true });
      const out = await exec.run(c);
      expect(out).toMatchObject({ ok: true, result: { orderStatus: 'CANCELLED' } });
      expect(await exec.run(c)).toEqual(out);
      expect(await db().orderPayment.count({ where: { orderId: o.id, refundOf: { not: null } } })).toBe(1);
      expect(await db().delivery.findFirstOrThrow({ where: { orderId: o.id } })).toMatchObject({ status: 'FAILED' });
    });

    it('не доставка — отказ кассы, не падение', async () => {
      const o = await tillOrder();
      const out = await exec.run(cmd('order.courier_returned', { orderId: o.id }));
      expect(out.ok).toBe(false);
      expect(out.errorCode).not.toBe('BOX_ERROR');
    });
  });

  describe('долги и столы', () => {
    it('оплата долга в открытую смену; больше остатка — отказ; без смены — NO_SHIFT', async () => {
      const debt = await db().debt.create({
        data: { branchId: world.branchId, orderId: randomUUID(), debtorKind: 'STAFF', debtorName: 'Aýna', amount: 60 },
      });
      const c = cmd('debt.repay', { debtId: debt.id, type: 'CASH', amount: 40 });
      expect(await exec.run(c)).toMatchObject({ ok: true, result: { debtId: debt.id, amount: 40 } });
      expect(await exec.run(c)).toMatchObject({ ok: true });
      expect(Number((await db().debt.findUniqueOrThrow({ where: { id: debt.id } })).repaidAmount)).toBe(40);
      expect((await exec.run(cmd('debt.repay', { debtId: debt.id, type: 'CARD', amount: 50 }))).ok).toBe(false);
      await closeShift();
      expect(await exec.run(cmd('debt.repay', { debtId: debt.id, type: 'CASH', amount: 10 }))).toMatchObject({ ok: false, errorCode: 'NO_SHIFT' });
    });

    it('сдвинуть столы и раздвинуть их обратно; без права — FORBIDDEN', async () => {
      expect(await exec.run(cmd('table.join', { tableId: world.assignedTableId, tableIds: [world.otherTableId] }, world.kitchenCtx.userId))).toMatchObject({ ok: false, errorCode: 'FORBIDDEN' });
      expect(await exec.run(cmd('table.join', { tableId: world.assignedTableId, tableIds: [world.otherTableId] }))).toMatchObject({ ok: true });
      expect(await db().diningTable.findUniqueOrThrow({ where: { id: world.otherTableId } })).toMatchObject({ parentTableId: world.assignedTableId });
      expect(await exec.run(cmd('table.split', { tableId: world.assignedTableId }))).toMatchObject({ ok: true });
      expect(await db().diningTable.findUniqueOrThrow({ where: { id: world.otherTableId } })).toMatchObject({ parentTableId: null });
    });
  });
});

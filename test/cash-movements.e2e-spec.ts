import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';
import { RequestContext } from '../src/common/types/request-context';

/// «Бухгалтерия», фаза 2 (Rasul, 8 Dec 2026): деньги из кассы не за заказ и
/// ожидаемые наличные при закрытии смены.
///
/// The world's shift opens with 0. The admin takes cash for a latte (10),
/// a guest gets 4 of another payment back, someone repays a debt in cash, and
/// the admin moves money in and out of the drawer.
describe('касса не за заказ', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let cashier: string;
  let admin: string;
  let adminCtx: RequestContext;

  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    cashier = fixture.tokenFor(world.cashierCtx);

    // A branch admin: the cashier's rights plus accounting.till_cash, which
    // the cashier role does not have.
    const prisma = fixture.prisma;
    const role = await prisma.role.create({ data: { name: 'BRANCH_ADMIN', scope: 'BRANCH' } });
    const cashierGrants = await prisma.rolePermission.findMany({ where: { roleId: world.cashierCtx.roleId } });
    await prisma.rolePermission.createMany({
      data: cashierGrants.map((g) => ({ roleId: role.id, permissionId: g.permissionId })),
    });
    const tillCash = await prisma.permission.create({ data: { name: 'accounting.till_cash', groupName: 'accounting' } });
    await prisma.rolePermission.create({ data: { roleId: role.id, permissionId: tillCash.id } });
    const user = await prisma.user.create({
      data: { tenantId: world.tenantId, username: 'Admin', phone: `+9935${Date.now() % 10000000}` },
    });
    await prisma.userRole.create({ data: { userId: user.id, roleId: role.id, branchId: world.branchId } });
    adminCtx = { ...world.cashierCtx, userId: user.id, roleId: role.id };
    admin = fixture.tokenFor(adminCtx);
  });

  const server = () => fixture.app.getHttpServer();
  const as = (token: string) => ({ Authorization: `Bearer ${token}` });
  const post = (path: string, body: object, token = admin) =>
    request(server()).post(path).set(as(token)).send(body);

  it('кассиру без accounting.till_cash — 403 на запись, список и сотрудников', async () => {
    await post('/cash-movements', { type: 'EXPENSE', amount: 10, comment: 'хлеб' }, cashier).expect(403);
    await request(server()).get('/cash-movements').set(as(cashier)).expect(403);
    await request(server()).get('/cash-movements/staff').set(as(cashier)).expect(403);
    expect(await fixture.prisma.cashMovement.count()).toBe(0);
  });

  it('расход пишется в открытую смену; без комментария — 400', async () => {
    await post('/cash-movements', { type: 'EXPENSE', amount: 10, comment: '   ' }).expect(400);
    await post('/cash-movements', { type: 'EXPENSE', amount: 0, comment: 'x' }).expect(400);
    await post('/cash-movements', { type: 'BRIBE', amount: 5, comment: 'x' }).expect(400);

    const category = randomUUID();
    const res = await post('/cash-movements', { type: 'EXPENSE', amount: 12.5, comment: ' хлеб ', categoryId: category }).expect(201);
    expect(res.body).toMatchObject({
      shiftId: world.shiftId,
      branchId: world.branchId,
      type: 'EXPENSE',
      amount: '12.50',
      comment: 'хлеб',
      categoryId: category,
      createdBy: adminCtx.userId,
      reversalOf: null,
    });
    const journal = await fixture.prisma.orderEvent.findFirst({ where: { action: 'cash.movement' } });
    expect(journal).toMatchObject({ actorUserId: adminCtx.userId });
  });

  it('аванс требует сотрудника этого кафе', async () => {
    await post('/cash-movements', { type: 'SALARY_ADVANCE', amount: 100, comment: 'аванс' }).expect(400);
    await post('/cash-movements', { type: 'SALARY_ADVANCE', amount: 100, comment: 'аванс', staffId: randomUUID() }).expect(400);

    const staff = await request(server()).get('/cash-movements/staff').set(as(admin)).expect(200);
    const waiter = staff.body.find((s: { id: string }) => s.id === world.waiterId);
    expect(waiter).toMatchObject({ name: 'Waiter' });

    const res = await post('/cash-movements', {
      type: 'SALARY_ADVANCE',
      amount: 100,
      comment: 'аванс',
      staffId: world.waiterId,
      categoryId: randomUUID(),
    }).expect(201);
    // A category belongs to an expense only.
    expect(res.body).toMatchObject({ staffId: world.waiterId, categoryId: null });
  });

  it('повтор с тем же id не берёт деньги дважды', async () => {
    const id = randomUUID();
    const first = await post('/cash-movements', { id, type: 'CASH_OUT', amount: 50, comment: 'инкассация' }).expect(201);
    const again = await post('/cash-movements', { id, type: 'CASH_OUT', amount: 50, comment: 'инкассация' }).expect(201);
    expect(again.body.id).toBe(first.body.id);
    expect(await fixture.prisma.cashMovement.count()).toBe(1);
  });

  it('без открытой смены — 409', async () => {
    await fixture.prisma.shift.update({ where: { id: world.shiftId }, data: { status: 'CLOSED', closedAt: new Date() } });
    await post('/cash-movements', { type: 'CASH_IN', amount: 5, comment: 'размен' }).expect(409);
  });

  it('ошибка исправляется сторно, один раз, и сторно не сторнируется', async () => {
    const wrong = await post('/cash-movements', { type: 'EXPENSE', amount: 120, comment: 'овощи' }).expect(201);
    await post(`/cash-movements/${wrong.body.id}/reverse`, { comment: 'ошибка' }, cashier).expect(403);
    await post(`/cash-movements/${wrong.body.id}/reverse`, { comment: '' }).expect(400);

    const reversal = await post(`/cash-movements/${wrong.body.id}/reverse`, { comment: 'ошибка' }).expect(201);
    expect(reversal.body).toMatchObject({ type: 'EXPENSE', amount: '-120.00', reversalOf: wrong.body.id, shiftId: world.shiftId });

    await post(`/cash-movements/${wrong.body.id}/reverse`, { comment: 'ещё раз' }).expect(409);
    await post(`/cash-movements/${reversal.body.id}/reverse`, { comment: 'назад' }).expect(400);
    await post(`/cash-movements/${randomUUID()}/reverse`, { comment: 'чужое' }).expect(404);

    // The original row is untouched.
    const original = await fixture.prisma.cashMovement.findUniqueOrThrow({ where: { id: wrong.body.id } });
    expect(original.amount.toFixed(2)).toBe('120.00');

    const list = await request(server()).get('/cash-movements').set(as(admin)).expect(200);
    expect(list.body.totals.EXPENSE).toEqual({ amount: '0.00', count: 2 });
    expect(list.body.movements.find((m: { id: string }) => m.id === wrong.body.id)).toMatchObject({ reversed: true, createdByName: 'Admin' });
  });

  it('закрытие смены считает ожидаемые наличные и расхождение', async () => {
    const prisma = fixture.prisma;
    await prisma.shift.update({ where: { id: world.shiftId }, data: { openingCash: 200 } });

    // A latte paid in cash, 10.
    const order = await request(server())
      .post('/orders')
      .set(as(cashier))
      .send({ orderType: 'TAKEAWAY', items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }] })
      .expect(201);
    await request(server())
      .post(`/orders/${order.body.id}/payments`)
      .set(as(cashier))
      .send({ type: 'CASH', amount: Number(order.body.total) })
      .expect(201);
    const pay = await prisma.orderPayment.findFirstOrThrow({ where: { orderId: order.body.id } });
    // 4 of it given back in cash.
    await request(server())
      .post(`/payments/${pay.id}/refund`)
      .set(as(cashier))
      .send({ amount: 4, reason: 'холодный' })
      .expect(201);
    // A debt repaid 20 in cash and 5 by card: only the cash is in the drawer.
    const debt = await prisma.debt.create({
      data: { branchId: world.branchId, orderId: randomUUID(), debtorKind: 'STAFF', debtorName: 'Waiter', amount: 30, repaidAmount: 25 },
    });
    await prisma.debtPayment.create({ data: { branchId: world.branchId, debtId: debt.id, shiftId: world.shiftId, type: 'CASH', amount: 20 } });
    await prisma.debtPayment.create({ data: { branchId: world.branchId, debtId: debt.id, shiftId: world.shiftId, type: 'CARD', amount: 5 } });

    await post('/cash-movements', { type: 'CASH_IN', amount: 100, comment: 'размен' }).expect(201);
    await post('/cash-movements', { type: 'EXPENSE', amount: 30, comment: 'хлеб' }).expect(201);
    await post('/cash-movements', { type: 'SALARY_ADVANCE', amount: 50, comment: 'аванс', staffId: world.waiterId }).expect(201);
    await post('/cash-movements', { type: 'CASH_OUT', amount: 70, comment: 'инкассация' }).expect(201);
    const oops = await post('/cash-movements', { type: 'EXPENSE', amount: 15, comment: 'ошибка' }).expect(201);
    await post(`/cash-movements/${oops.body.id}/reverse`, { comment: 'не было' }).expect(201);

    const total = Number(order.body.total);
    // 200 + total − 4 + 20 + 100 − 30 − 50 − 70
    const expected = (200 + total - 4 + 20 + 100 - 30 - 50 - 70).toFixed(2);

    const current = await request(server()).get('/shifts/current').set(as(cashier)).expect(200);
    expect(current.body.expectedCash).toBe(expected);
    expect(current.body.drawer).toEqual({
      openingCash: '200.00',
      cashPayments: total.toFixed(2),
      cashRefunds: '4.00',
      debtRepaidCash: '20.00',
      cashIn: '100.00',
      expenses: '30.00',
      salaryAdvances: '50.00',
      cashOut: '70.00',
      // Переводов между кассами в этой смене не было (11 Dec 2026).
      transfersOut: '0.00',
      transfersIn: '0.00',
      expectedCash: expected,
      // Сверка смены (9 Dec 2026): the terminal on its own.
      cardPayments: '0.00',
      cardRefunds: '0.00',
      debtRepaidCard: '5.00',
      expectedCard: '5.00',
      otherPayments: '0.00',
      otherRefunds: '0.00',
      // Доставка — курьерам (12 Dec 2026): no delivery in this shift.
      deliveryFeesCash: '0.00',
      deliveryFeesCard: '0.00',
      deliveryFeesOther: '0.00',
    });
    // The fields an older till reads are where they were.
    expect(current.body).toMatchObject({ id: world.shiftId, status: 'OPEN', debtRepaidCash: '20.00' });

    const closed = await request(server())
      .post('/shifts/close')
      .set(as(cashier))
      .send({ closingCash: Number(expected) - 5 })
      .expect(201);
    expect(closed.body).toMatchObject({
      id: world.shiftId,
      status: 'CLOSED',
      expectedCash: expected,
      cashDifference: '-5.00',
    });
    const journal = await prisma.orderEvent.findFirst({ where: { action: 'shift.closed' } });
    expect(journal?.details).toMatchObject({ expectedCash: expected, cashDifference: '-5.00' });

    // A shift's list is open to the cabinet's view as well, with its drawer.
    const list = await request(server()).get(`/cash-movements?shiftId=${world.shiftId}`).set(as(admin)).expect(200);
    expect(list.body.drawer.expectedCash).toBe(expected);
    expect(list.body.movements).toHaveLength(6);
  });

  it('без открытой смены список пуст', async () => {
    await fixture.prisma.shift.update({ where: { id: world.shiftId }, data: { status: 'CLOSED', closedAt: new Date() } });
    const list = await request(server()).get('/cash-movements').set(as(admin)).expect(200);
    expect(list.body).toMatchObject({ shift: null, drawer: null, movements: [] });
  });

  it('статьи расхода: пусто, пока облачный справочник не доехал', async () => {
    const res = await request(server()).get('/cash-movements/categories').set(as(admin)).expect(200);
    expect(res.body).toEqual([]);
  });

  it('строка попадает в outbox синка', async () => {
    const res = await post('/cash-movements', { type: 'CASH_IN', amount: 5, comment: 'размен' }).expect(201);
    const rows = await fixture.prisma.$queryRawUnsafe<{ op: string }[]>(
      `SELECT op FROM sync_outbox WHERE table_name = 'cash_movements' AND row_pk::jsonb ->> 'id' = $1`,
      res.body.id,
    );
    expect(rows.map((r) => r.op)).toEqual(['INSERT']);
  });
});

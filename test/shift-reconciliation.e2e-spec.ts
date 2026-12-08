import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// Сверка смены и отчёты «по сменам» на боксе (Rasul, 8 Dec 2026: «нужно
/// добавить логику сверки реальных денег и системных … показать заказы не
/// только по дням, а по сменам»).
///
/// The world's shift is the evening one: opened at 18:00 Ashgabat on the 8th.
/// A bill paid at 00:30 belongs to it, and the close stores what the system
/// expected, what the cashier counted and the difference per method.
describe('сверка смены на боксе', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let token: string;

  const server = () => fixture.app.getHttpServer();
  const as = () => ({ Authorization: `Bearer ${token}` });
  const get = (path: string) => request(server()).get(path).set(as());

  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    const prisma = fixture.prisma;
    await prisma.branch.update({ where: { id: world.branchId }, data: { timezone: 'Asia/Ashgabat' } });
    const permission = await prisma.permission.upsert({
      where: { name: 'reports.view' },
      update: {},
      create: { name: 'reports.view', groupName: 'reports' },
    });
    await prisma.rolePermission.create({ data: { roleId: world.cashierCtx.roleId, permissionId: permission.id } });
    token = fixture.tokenFor(world.cashierCtx);
  });

  /// A takeaway latte paid by `type` through the till's own routes.
  async function paidOrder(type: 'CASH' | 'CARD') {
    const order = await request(server())
      .post('/orders')
      .set(as())
      .send({ orderType: 'TAKEAWAY', items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }] })
      .expect(201);
    await request(server()).post(`/orders/${order.body.id}/payments`).set(as()).send({ type, amount: Number(order.body.total) }).expect(201);
    return { id: order.body.id as string, total: Number(order.body.total) };
  }

  it('закрытие пишет на смену ожидаемое, пересчитанное и разницу по наличным и по карте', async () => {
    await fixture.prisma.shift.update({ where: { id: world.shiftId }, data: { openingCash: 100 } });
    const cash = await paidOrder('CASH');
    const card = await paidOrder('CARD');

    const current = await get('/shifts/current').expect(200);
    expect(current.body.expectedCard).toBe(card.total.toFixed(2));
    expect(current.body.drawer.expectedCard).toBe(card.total.toFixed(2));

    const expectedCash = 100 + cash.total;
    const closed = await request(server())
      .post('/shifts/close')
      .set(as())
      .send({ closingCash: expectedCash - 7, countedCard: card.total + 3 })
      .expect(201);
    expect(closed.body).toMatchObject({
      status: 'CLOSED',
      expectedCash: expectedCash.toFixed(2),
      cashDifference: '-7.00',
      expectedCard: card.total.toFixed(2),
      cardDifference: '3.00',
    });

    const row = await fixture.prisma.shift.findUniqueOrThrow({ where: { id: world.shiftId } });
    expect(row.expectedCash?.toFixed(2)).toBe(expectedCash.toFixed(2));
    expect(row.countedCard?.toFixed(2)).toBe((card.total + 3).toFixed(2));
    expect(row.cashDifference?.toFixed(2)).toBe('-7.00');
    expect(row.cardDifference?.toFixed(2)).toBe('3.00');

    // The close travels to the cloud whole: one capture with every column.
    const rows = await fixture.prisma.$queryRawUnsafe<{ payload: Record<string, unknown> }[]>(
      `SELECT payload FROM sync_outbox WHERE table_name = 'shifts' AND row_pk::jsonb ->> 'id' = $1 ORDER BY id DESC LIMIT 1`,
      world.shiftId,
    );
    expect(rows[0].payload).toMatchObject({ cash_difference: -7, card_difference: 3 });
  });

  it('старая касса закрывает смену без итога терминала: разницы по карте нет', async () => {
    await paidOrder('CARD');
    const closed = await request(server()).post('/shifts/close').set(as()).send({ closingCash: 0 }).expect(201);
    expect(closed.body.cardDifference).toBeNull();
    expect(closed.body.cashDifference).toBe('0.00');
  });

  it('отрицательный итог терминала — 400', async () => {
    await request(server()).post('/shifts/close').set(as()).send({ closingCash: 0, countedCard: -1 }).expect(400);
  });

  it('«Касса за день / смену»: необъяснённая разница — реальные деньги; объяснение из кабинета приходит синком', async () => {
    const cash = await paidOrder('CASH');
    await request(server()).post('/shifts/close').set(as()).send({ closingCash: cash.total - 10 }).expect(201);

    let r = await get(`/reports/shift-cash?shiftIds=${world.shiftId}`).expect(200);
    expect(r.body.rule).toMatch(/real money/);
    const s = r.body.shifts[0];
    expect(s).toMatchObject({ id: world.shiftId, reconciled: true });
    expect(s.system.total).toBe(cash.total.toFixed(2));
    expect(s.difference.cash).toBe('-10.00');
    expect(s.unexplained.total).toBe('-10.00');
    expect(s.realMoney).toBe((cash.total - 10).toFixed(2));
    expect(r.body.totals.realMoney).toBe((cash.total - 10).toFixed(2));

    // The cabinet's explanation lands as sync would write it.
    await fixture.prisma.shiftReconciliation.create({
      data: { branchId: world.branchId, shiftId: world.shiftId, method: 'CASH', kind: 'UNRECORDED_EXPENSE', amount: -10, comment: 'хлеб' },
    });
    r = await get(`/reports/shift-cash?shiftIds=${world.shiftId}`).expect(200);
    expect(r.body.shifts[0]).toMatchObject({ explained: { cash: '-10.00' }, unexplained: { total: '0.00' } });
    expect(r.body.shifts[0].realMoney).toBe(cash.total.toFixed(2));
    expect(r.body.shifts[0].explanations).toHaveLength(1);
  });

  it('заказ, оплаченный в 00:30, — в вечерней смене, а с концом дня 05:00 — во вчерашнем дне', async () => {
    const prisma = fixture.prisma;
    // The evening shift opened at 18:00 on the 8th (13:00 UTC).
    await prisma.shift.update({ where: { id: world.shiftId }, data: { openedAt: new Date('2026-12-08T13:00:00Z') } });
    const late = await paidOrder('CASH');
    // The bill was paid at 00:30 on the 9th.
    await prisma.order.update({ where: { id: late.id }, data: { createdAt: new Date('2026-12-08T19:20:00Z') } });
    await prisma.orderPayment.updateMany({ where: { orderId: late.id }, data: { capturedAt: new Date('2026-12-08T19:30:00Z'), createdAt: new Date('2026-12-08T19:30:00Z') } });

    const byShift = await get(`/reports/sales?shiftIds=${world.shiftId}`).expect(200);
    expect(byShift.body.summary.orders).toBe(1);
    expect(byShift.body.byShift).toEqual([expect.objectContaining({ shiftId: world.shiftId, orders: 1 })]);

    const day9 = await get('/reports/sales?from=2026-12-09&to=2026-12-09').expect(200);
    expect(day9.body.summary.paid).toBe(late.total);
    await prisma.branch.update({ where: { id: world.branchId }, data: { dayStartMinutes: 300 } });
    const day8 = await get('/reports/sales?from=2026-12-08&to=2026-12-08').expect(200);
    expect(day8.body.summary.paid).toBe(late.total);
    expect(day8.body.period.dayStart).toBe('05:00');
    const day9cut = await get('/reports/sales?from=2026-12-09&to=2026-12-09').expect(200);
    expect(day9cut.body.summary.paid).toBe(0);
    expect((await get('/reports/settings').expect(200)).body).toEqual({ dayStart: '05:00' });

    const list = await get('/reports/shifts?from=2026-12-08&to=2026-12-08').expect(200);
    expect(list.body.shifts.map((x: { id: string }) => x.id)).toEqual([world.shiftId]);
  });

  it('чужая или кривая смена — 400', async () => {
    await get(`/reports/sales?shiftIds=${randomUUID()}`).expect(400);
    await get('/reports/sales?shiftIds=nope').expect(400);
  });
});

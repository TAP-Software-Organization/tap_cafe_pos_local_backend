import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';
import { ShiftReportService } from '../src/modules/shifts/shift-report.service';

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

  /// Отчёт о смене на бумаге (Расул, 16 дек 2026): «сколько было скидок,
  /// сколько взялось за сервис, сколько должно быть, сколько есть, сколько
  /// отдали или внесли». Печать идёт на кассовый принтер; здесь проверяется
  /// то, что на бумагу попадает, — цифры.
  describe('отчёт о смене на бумаге', () => {
    const reports = () => fixture.app.get(ShiftReportService);

    const composed = async () => {
      const shift = await fixture.prisma.shift.findUniqueOrThrow({ where: { id: world.shiftId } });
      return (await reports().compose(shift, 80, 'ru'))
        .replace(/\x1b@|\x1bB..|\x1bt.|\x1bE.|\x1ba.|\x1bd.|\x1bm|\x1d!.|\x1c\.|\x1b3.|\x1b2/g, '')
        .split('\n');
    };
    const lineWith = (lines: string[], label: string) => lines.find((l) => l.startsWith(label));

    it('печатает то же «должно быть», что и сверка, и называет недостачу', async () => {
      await fixture.prisma.shift.update({ where: { id: world.shiftId }, data: { openingCash: 100 } });
      const cash = await paidOrder('CASH');
      const card = await paidOrder('CARD');
      const expectedCash = 100 + cash.total;

      await request(server())
        .post('/shifts/close')
        .set(as())
        .send({ closingCash: expectedCash - 7, countedCard: card.total, notes: 'Разменяли сотню' })
        .expect(201);

      const lines = await composed();
      expect(lines).toContain('ОТЧЁТ О СМЕНЕ');
      // Касса продала два чека — выручка складывается из обоих.
      expect(lineWith(lines, 'Чеков')).toContain('2');
      expect(lineWith(lines, 'ВЫРУЧКА')).toContain((cash.total + card.total).toFixed(2));
      expect(lineWith(lines, 'Наличные')).toContain(cash.total.toFixed(2));
      expect(lineWith(lines, 'Карта')).toContain(card.total.toFixed(2));
      // Главное: «должно быть» на бумаге — то же число, что записала сверка.
      expect(lineWith(lines, 'На начало')).toContain('100.00');
      expect(lineWith(lines, 'Должно быть')).toContain(expectedCash.toFixed(2));
      expect(lineWith(lines, 'Пересчитано')).toContain((expectedCash - 7).toFixed(2));
      expect(lineWith(lines, 'Недостача')).toContain('7.00');
      expect(lines.some((l) => l.includes('Разменяли сотню'))).toBe(true);
    });

    it('внесения и изъятия видны отдельными строками', async () => {
      // Деньги из ящика двигает тот, у кого есть на это право.
      const till = await fixture.prisma.permission.upsert({
        where: { name: 'accounting.till_cash' },
        update: {},
        create: { name: 'accounting.till_cash', groupName: 'accounting' },
      });
      await fixture.prisma.rolePermission.create({
        data: { roleId: world.cashierCtx.roleId, permissionId: till.id },
      });

      const cash = await paidOrder('CASH');
      await request(server())
        .post('/cash-movements')
        .set(as())
        .send({ id: randomUUID(), type: 'CASH_IN', amount: 50, comment: 'Размен' })
        .expect(201);
      await request(server())
        .post('/cash-movements')
        .set(as())
        .send({ id: randomUUID(), type: 'EXPENSE', amount: 30, comment: 'Вода' })
        .expect(201);

      const expected = cash.total + 50 - 30;
      await request(server()).post('/shifts/close').set(as()).send({ closingCash: expected }).expect(201);

      const lines = await composed();
      expect(lineWith(lines, 'Внесения')).toContain('50.00');
      expect(lineWith(lines, 'Расходы')).toContain('-30.00');
      expect(lineWith(lines, 'Должно быть')).toContain(expected.toFixed(2));
      // Сошлось — так и написано, чтобы ноль не искали глазами среди цифр.
      expect(lineWith(lines, 'Сходится')).toContain('0.00');
    });

    /// Главное свойство бумаги: её строки складываются ровно в ту выручку,
    /// которая на ней же напечатана. Иначе старший смены считает сам и
    /// каждый раз получает другое число.
    it('блюда, обслуживание и скидки складываются в выручку', async () => {
      // Десять процентов за обслуживание — как их ставит кафе.
      const service = await request(server())
        .post('/settings/service-charges')
        .set(as())
        .send({ name: 'Обслуживание', chargeType: 'PERCENT', amount: 10 })
        .expect(201);

      const order = await request(server())
        .post('/orders')
        .set(as())
        .send({ orderType: 'TAKEAWAY', items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 2 }] })
        .expect(201);
      await request(server())
        .post(`/orders/${order.body.id}/service-charges`)
        .set(as())
        .send({ serviceChargeId: service.body.id })
        .expect(201);

      const priced = await request(server()).get(`/orders/${order.body.id}`).set(as()).expect(200);
      const total = Number(priced.body.total);
      await request(server())
        .post(`/orders/${order.body.id}/payments`)
        .set(as())
        .send({ type: 'CASH', amount: total })
        .expect(201);
      await request(server()).post('/shifts/close').set(as()).send({ closingCash: total }).expect(201);

      const lines = await composed();
      const figure = (label: string) =>
        Number((lineWith(lines, label) ?? '').trim().split(/\s+/).pop());

      const dishes = figure('Блюда и напитки');
      const serviceLine = figure('Обслуживание');
      const discounts = Math.abs(figure('Скидка'));
      const revenue = figure('ВЫРУЧКА');
      expect(revenue).toBe(total);
      // Подытог плюс обслуживание минус скидки — ровно напечатанная выручка.
      expect(dishes + serviceLine - discounts).toBeCloseTo(revenue, 2);
      // Обслуживание взяли процентом от еды, а не выдумали.
      expect(serviceLine).toBeCloseTo(dishes * 0.1, 2);
    });

    /// Счёт в долг даёт выручку без денег: без своей строки оплаты не
    /// сходятся с выручкой, и кассир ищет несуществующую ошибку.
    it('счёт, закрытый в долг, виден отдельной строкой', async () => {
      const debt = await fixture.prisma.permission.upsert({
        where: { name: 'orders.debt' },
        update: {},
        create: { name: 'orders.debt', groupName: 'orders' },
      });
      await fixture.prisma.rolePermission.create({
        data: { roleId: world.cashierCtx.roleId, permissionId: debt.id },
      });

      const paid = await paidOrder('CASH');
      const order = await request(server())
        .post('/orders')
        .set(as())
        .send({ orderType: 'TAKEAWAY', items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }] })
        .expect(201);
      const owed = Number(order.body.total);
      await request(server())
        .post(`/orders/${order.body.id}/debt`)
        .set(as())
        .send({ debtorKind: 'STAFF', debtorId: world.waiterId })
        .expect(201);

      await request(server()).post('/shifts/close').set(as()).send({ closingCash: paid.total }).expect(201);

      const lines = await composed();
      expect(lineWith(lines, 'В долг')).toContain(owed.toFixed(2));
      // Выручка смены — оба счёта, а в ящике только оплаченный.
      expect(lineWith(lines, 'ВЫРУЧКА')).toContain((paid.total + owed).toFixed(2));
      expect(lineWith(lines, 'Должно быть')).toContain(paid.total.toFixed(2));
      expect(lineWith(lines, 'Сходится')).toContain('0.00');
    });

    it('смена без заказов печатается без выдумок', async () => {
      await request(server()).post('/shifts/close').set(as()).send({ closingCash: 0 }).expect(201);
      const lines = await composed();
      expect(lineWith(lines, 'Чеков')).toContain('0');
      expect(lineWith(lines, 'Средний чек')).toContain('0.00');
      expect(lineWith(lines, 'ВЫРУЧКА')).toContain('0.00');
      // Времени столов в обычном кафе нет — строки тоже.
      expect(lines.some((l) => l.startsWith('Время столов'))).toBe(false);
      // А «отменено — 0» печатается: смена прошла без отмен, и это видно.
      expect(lineWith(lines, 'Отменено заказов')).toContain('0');
    });
  });
});

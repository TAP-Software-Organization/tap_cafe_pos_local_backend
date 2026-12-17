import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// Стол, который продаётся часами: бильярд.
///
/// Гость приходит играть и заказывает еду. Время считает бокс — рядом со
/// столом, потому что интернет в кафе пропадает, а время не должно
/// останавливаться вместе с ним. Всё, что натикало, ложится в тот же счёт,
/// что и еда, и стол держит его до оплаты.
describe('стол продаётся часами', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let token: string;

  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    // Отчёт по столам читает тот, кто видит отчёты. Общий мир это право не
    // выдаёт — его заводят спеки, которым оно нужно (иначе две спеки
    // поспорят за уникальное имя права).
    const reports = await fixture.prisma.permission.create({
      data: { name: 'reports.view', groupName: 'reports' },
    });
    await fixture.prisma.rolePermission.create({
      data: { roleId: world.cashierCtx.roleId, permissionId: reports.id },
    });
    // Время столов продаёт не всякое кафе: галочку ставит платформа, и без
    // неё бокс отказывает даже заведению правила цены.
    await fixture.prisma.branch.update({
      where: { id: world.branchId },
      data: { sellsTableTime: true },
    });
    token = fixture.tokenFor(world.cashierCtx);
  });

  const server = () => fixture.app.getHttpServer();
  const as = (t: string) => (req: request.Test) => req.set('Authorization', `Bearer ${t}`);

  /** Цена часа на весь филиал: круглосуточно, минималка и шаг. */
  const priceHour = async (over: Record<string, unknown> = {}) => {
    const res = await as(token)(request(server()).post('/table-time/tariffs'))
      .send({ name: 'День', pricePerHour: 40, minMinutes: 30, roundingMinutes: 15, ...over })
      .expect(201);
    return res.body as { id: string; name: string };
  };

  const start = async (tableId: string, body: Record<string, unknown> = {}) => {
    const res = await as(token)(request(server()).post('/table-time/sessions'))
      .send({ tableId, ...body })
      .expect(201);
    return res.body as {
      id: string;
      status: string;
      minutes: number;
      amount: string;
      orderId: string;
      prepaidWarning: boolean;
      prepaidMinutes: number | null;
    };
  };

  const stop = async (id: string) => {
    const res = await as(token)(request(server()).post(`/table-time/sessions/${id}/stop`)).expect(
      201,
    );
    return res.body as { status: string; minutesBilled: number; billedAmount: string };
  };

  const board = async () => {
    const res = await as(token)(request(server()).get('/table-time/board')).expect(200);
    return res.body as {
      items: {
        tableId: string;
        tableName: string;
        sellsTime: boolean;
        pricePerHour: string | null;
        session: null | { id: string; status: string; minutes: number; prepaidWarning: boolean };
        orderNumber: number | null;
        billTotal: string | null;
      }[];
    };
  };

  const bill = async (orderId: string) => {
    const order = await fixture.prisma.order.findUniqueOrThrow({
      where: { id: orderId },
      include: { serviceCharges: true, items: true },
    });
    return order;
  };

  it('стол без тарифа временем не торгует', async () => {
    await as(token)(request(server()).post('/table-time/sessions'))
      .send({ tableId: world.assignedTableId })
      .expect(400)
      .expect((res) => expect(String(res.body.message)).toContain('нет тарифа'));

    const { items } = await board();
    expect(items.every((i) => !i.sellsTime)).toBe(true);
  });

  it('старт открывает счёт и занимает стол', async () => {
    await priceHour();
    const session = await start(world.assignedTableId);

    expect(session.status).toBe('RUNNING');
    expect(session.orderId).toBeTruthy();

    const table = await fixture.prisma.diningTable.findUniqueOrThrow({
      where: { id: world.assignedTableId },
    });
    expect(table.status).toBe('OCCUPIED');

    const order = await bill(session.orderId);
    expect(order.orderType).toBe('DINE_IN');
    expect(order.tableId).toBe(world.assignedTableId);
    expect(order.items).toHaveLength(0);
  });

  it('второй старт по тому же столу отказывают', async () => {
    await priceHour();
    await start(world.assignedTableId);
    await as(token)(request(server()).post('/table-time/sessions'))
      .send({ tableId: world.assignedTableId })
      .expect(409)
      .expect((res) => expect(String(res.body.message)).toContain('уже играет'));
  });

  it('новую игру не начать, пока за прошлую не заплатили', async () => {
    // Перерыв у игры свой — пауза. Стоп значит, что компания доиграла и
    // платит: пока счёт открыт, следующих за этот стол не сажают, иначе
    // три игры слипнутся в один счёт, за который никто не отвечает.
    await priceHour({ pricePerHour: 60, minMinutes: 30, roundingMinutes: 30 });
    const first = await start(world.assignedTableId);
    await stop(first.id);

    const refused = await as(token)(
      request(server())
        .post('/table-time/sessions')
        .send({ tableId: world.assignedTableId }),
    ).expect(409);
    expect(String((refused.body as { message?: string }).message)).toContain('не оплачен');
  });

  it('счёт за одно время печатается: компания играла и ничего не заказала', async () => {
    // Бильярдная без кухни — обычное дело: гость платит за час и уходит.
    // Пока бумагу давали только за еду, такой счёт не печатался вовсе.
    await priceHour({ pricePerHour: 60, minMinutes: 30, roundingMinutes: 30 });
    const game = await start(world.assignedTableId);
    await stop(game.id);

    const billed = await as(token)(
      request(server()).post(`/orders/${game.orderId}/bill`).send({}),
    ).expect(201);
    expect(Number((billed.body as { billAmount: string }).billAmount)).toBeGreaterThan(0);
  });

  it('кафе без бильярда времени не продаёт: ни правил, ни игр', async () => {
    // Признак бильярдной — галочка платформы, а не наличие тарифа, который
    // кафе заводило себе само. Касса эти экраны прячет, но прятать мало:
    // без отказа здесь флаг обходился бы запросом.
    await fixture.prisma.branch.update({
      where: { id: world.branchId },
      data: { sellsTableTime: false },
    });

    const tariff = await as(token)(
      request(server())
        .post('/table-time/tariffs')
        .send({ name: 'День', pricePerHour: 40, minMinutes: 30, roundingMinutes: 15 }),
    ).expect(403);
    expect(String((tariff.body as { message?: string }).message)).toContain('не продаёт');

    await as(token)(
      request(server()).post('/table-time/sessions').send({ tableId: world.assignedTableId }),
    ).expect(403);
  });

  it('минималка: минута игры — счёт за полчаса', async () => {
    await priceHour({ pricePerHour: 40, minMinutes: 30, roundingMinutes: 15 });
    const session = await start(world.assignedTableId);
    const closed = await stop(session.id);

    expect(closed.status).toBe('CLOSED');
    expect(closed.minutesBilled).toBe(30);
    // Полчаса по сорок за час.
    expect(closed.billedAmount).toBe('20.00');

    const order = await bill(session.orderId);
    expect(order.serviceCharges).toHaveLength(1);
    const line = order.serviceCharges[0];
    expect(line.nameSnapshot).toContain('Время');
    expect(line.nameSnapshot).toContain('30 мин');
    expect(line.tableSessionId).toBe(session.id);
    expect(line.chargeType).toBe('FIXED');
    expect(Number(line.total)).toBe(20);
    expect(Number(order.total)).toBe(20);
  });

  it('время и еда — на одном счёте, и процент берётся с них вместе', async () => {
    await priceHour({ pricePerHour: 60, minMinutes: 60, roundingMinutes: 60 });

    // Пятнадцать процентов за обслуживание, как их ставит кафе — заведены
    // до того, как гость сел: автоуслуги встают при открытии счёта.
    await as(token)(request(server()).post('/settings/service-charges'))
      .send({ name: 'Обслуживание', chargeType: 'PERCENT', amount: 15, isAuto: true })
      .expect(201);

    const session = await start(world.assignedTableId);

    await as(token)(request(server()).post(`/orders/${session.orderId}/items`))
      .send({ itemType: 'DISH', dishId: world.dishId, quantity: 1 })
      .expect(201);

    await stop(session.id);
    const order = await bill(session.orderId);

    const time = order.serviceCharges.find((c) => c.tableSessionId)!;
    const service = order.serviceCharges.find((c) => !c.tableSessionId)!;
    expect(Number(time.total)).toBe(60);
    // Процент считается от еды и от часа игры вместе: на бильярде время и
    // есть счёт, и услуга, которая его не видит, считает не то (Расул,
    // 17 дек 2026).
    expect(Number(service.total)).toBeCloseTo((Number(order.subtotal) + 60) * 0.15, 2);
  });

  /// Расул, 17 дек 2026: «у нас есть столы, где включено только время. Когда
  /// я включаю скидку, она скидку не считает».
  describe('процент считается и от времени', () => {
    const percentService = (over: Record<string, unknown> = {}) =>
      as(token)(request(server()).post('/settings/service-charges'))
        .send({ name: 'Персонал', chargeType: 'PERCENT', amount: 20, direction: 'DISCOUNT', ...over })
        .expect(201);

    const putService = (orderId: string, id: string) =>
      as(token)(request(server()).put(`/orders/${orderId}/service-charges`))
        .send({ serviceChargeIds: [id] })
        .expect(200);

    it('скидка снимает с игры на столе, где еды нет совсем', async () => {
      await priceHour({ pricePerHour: 60, minMinutes: 60, roundingMinutes: 60 });
      const service = await percentService();
      const session = await start(world.assignedTableId);
      await stop(session.id);

      await putService(session.orderId, (service.body as { id: string }).id);
      const order = await bill(session.orderId);

      // Час по шестьдесят, минус пятая часть.
      const discount = order.serviceCharges.find((c) => !c.tableSessionId)!;
      expect(Number(discount.total)).toBe(12);
      expect(Number(order.total)).toBe(48);
    });

    it('скидка растёт вместе с игрой и едой', async () => {
      await priceHour({ pricePerHour: 60, minMinutes: 60, roundingMinutes: 60 });
      const service = await percentService({ amount: 50 });
      const session = await start(world.assignedTableId);
      await as(token)(request(server()).post(`/orders/${session.orderId}/items`))
        .send({ itemType: 'DISH', dishId: world.dishId, quantity: 1 })
        .expect(201);
      await stop(session.id);
      await putService(session.orderId, (service.body as { id: string }).id);

      const order = await bill(session.orderId);
      const food = Number(order.subtotal);
      const discount = order.serviceCharges.find((c) => !c.tableSessionId)!;
      expect(Number(discount.total)).toBeCloseTo((food + 60) / 2, 2);
      expect(Number(order.total)).toBeCloseTo((food + 60) / 2, 2);
    });

    it('бумага считает так же, как заказ: скидка снимает и со времени', async () => {
      // Экран кассы показывал скидку с еды и игры, а печать считала её с
      // одной еды: гость получал бумагу дороже, чем заказ в кассе
      // (Расул, 18 дек 2026).
      await priceHour({ pricePerHour: 60, minMinutes: 60, roundingMinutes: 60 });
      const service = await percentService({ amount: 50 });
      const session = await start(world.assignedTableId);
      await as(token)(request(server()).post(`/orders/${session.orderId}/items`))
        .send({ itemType: 'DISH', dishId: world.dishId, quantity: 1 })
        .expect(201);
      await stop(session.id);
      await putService(session.orderId, (service.body as { id: string }).id);

      const order = await bill(session.orderId);
      await as(token)(request(server()).post(`/orders/${session.orderId}/bill`)).expect(201);

      const printed = await fixture.prisma.order.findUniqueOrThrow({
        where: { id: session.orderId },
      });
      expect(Number(printed.billAmount)).toBeCloseTo(Number(order.total), 2);
      expect(Number(printed.billAmount)).toBeCloseTo((Number(order.subtotal) + 60) / 2, 2);
    });
  });

  it('строку за время не снимает переключатель услуг', async () => {
    await priceHour();
    const session = await start(world.assignedTableId);
    await stop(session.id);

    await as(token)(request(server()).put(`/orders/${session.orderId}/service-charges`))
      .send({ serviceChargeIds: [] })
      .expect(200);

    const order = await bill(session.orderId);
    expect(order.serviceCharges.filter((c) => c.tableSessionId)).toHaveLength(1);
  });

  it('пауза не считается, а журнал её помнит', async () => {
    await priceHour({ minMinutes: 0, roundingMinutes: 1 });
    const session = await start(world.assignedTableId);

    const paused = await as(token)(
      request(server()).post(`/table-time/sessions/${session.id}/pause`),
    )
      .send({ reason: 'погас свет' })
      .expect(201);
    expect(paused.body.status).toBe('PAUSED');

    const resumed = await as(token)(
      request(server()).post(`/table-time/sessions/${session.id}/resume`),
    ).expect(201);
    expect(resumed.body.status).toBe('RUNNING');
    expect(resumed.body.pausedMinutes).toBe(0);

    const events = await fixture.prisma.orderEvent.findMany({
      where: { action: { startsWith: 'table_time.' } },
      orderBy: { occurredAt: 'asc' },
    });
    expect(events.map((e) => e.action)).toEqual([
      'table_time.started',
      'table_time.paused',
      'table_time.resumed',
    ]);
    expect(JSON.stringify(events[1].details)).toContain('погас свет');
  });

  it('паузу ставит не всякий: кассиру без права — отказ', async () => {
    await priceHour();
    const session = await start(world.assignedTableId);

    // Роль без права на правку времени: сеанс открыть может, паузу — нет.
    const role = await fixture.prisma.role.create({
      data: { name: 'CASHIER_NO_FIX', scope: 'BRANCH' },
    });
    const keep = await fixture.prisma.permission.findMany({
      where: { name: { in: ['orders.create', 'orders.view', 'orders.table_time', 'tables.view'] } },
    });
    await fixture.prisma.rolePermission.createMany({
      data: keep.map((p) => ({ roleId: role.id, permissionId: p.id })),
    });
    const thinUser = await fixture.prisma.user.create({
      data: { tenantId: world.tenantId, username: 'Кассир без права', phone: `+9936${Date.now() % 10000000}` },
    });
    await fixture.prisma.userRole.create({
      data: { userId: thinUser.id, roleId: role.id, branchId: world.branchId },
    });
    const thin = fixture.tokenFor({ ...world.cashierCtx, userId: thinUser.id, roleId: role.id });

    await as(thin)(request(server()).post(`/table-time/sessions/${session.id}/pause`))
      .send({})
      .expect(403);
  });

  it('оплаченное вперёд время предупреждает кассира', async () => {
    await priceHour({ minMinutes: 0, roundingMinutes: 1 });
    const session = await start(world.assignedTableId, { prepaidMinutes: 1 });
    expect(session.prepaidMinutes).toBe(1);
    expect(session.prepaidWarning).toBe(true);

    const extended = await as(token)(
      request(server()).post(`/table-time/sessions/${session.id}/extend`),
    )
      .send({ minutes: 60 })
      .expect(201);
    expect(extended.body.prepaidMinutes).toBe(61);
    expect(extended.body.prepaidWarning).toBe(false);
  });

  it('перенос на другой стол не теряет времени и не берёт минималку дважды', async () => {
    await priceHour({ pricePerHour: 60, minMinutes: 60, roundingMinutes: 60 });
    const session = await start(world.assignedTableId);

    const moved = await as(token)(request(server()).post(`/table-time/sessions/${session.id}/move`))
      .send({ tableId: world.otherTableId, reason: 'сломался кий' })
      .expect(201);
    expect(moved.body.id).not.toBe(session.id);
    expect(moved.body.movedFromSessionId).toBe(session.id);
    expect(moved.body.orderId).toBe(session.orderId);

    const closed = await stop(moved.body.id as string);
    // Час минималки на всю игру, а не по часу за каждый стол.
    expect(closed.minutesBilled).toBe(60);
    expect(closed.billedAmount).toBe('60.00');

    const order = await bill(session.orderId);
    const lines = order.serviceCharges.filter((c) => c.tableSessionId);
    expect(lines).toHaveLength(1);
    expect(lines[0].nameSnapshot).toContain('Table 1 → Table 2');
  });

  it('живая доска показывает стол, счёт и цену часа', async () => {
    await priceHour({ pricePerHour: 55 });
    const session = await start(world.assignedTableId, { guestsCount: 4 });

    const { items } = await board();
    const mine = items.find((i) => i.tableId === world.assignedTableId)!;
    expect(mine.sellsTime).toBe(true);
    expect(mine.pricePerHour).toBe('55.00');
    expect(mine.session?.id).toBe(session.id);
    expect(mine.session?.status).toBe('RUNNING');
    expect(mine.orderNumber).toBeGreaterThan(0);

    const free = items.find((i) => i.tableId === world.otherTableId)!;
    expect(free.session).toBeNull();
  });

  it('часы идут и на плане зала: стол отдаёт счётчик вместе с собой', async () => {
    // План зала открывают чаще всего. Если счётчик виден только в своей
    // вкладке, администратор узнаёт о кончившемся оплаченном времени
    // последним.
    await priceHour({ pricePerHour: 60 });
    const session = await start(world.assignedTableId, { guestsCount: 2, prepaidMinutes: 60 });

    const plan = await as(token)(request(server()).get('/tables/floor-plan')).expect(200);
    const halls = plan.body.halls as { tables: { id: string; timer: Record<string, unknown> | null }[] }[];
    const all = halls.flatMap((h) => h.tables);
    const mine = all.find((t) => t.id === world.assignedTableId)!;
    expect(mine.timer).toMatchObject({
      id: session.id,
      status: 'RUNNING',
      minutes: expect.any(Number),
      amount: expect.any(String),
      prepaidOver: false,
    });
    expect(typeof mine.timer!.resumedAt).toBe('string');
    // Свободный стол счётчика не несёт — карточка рисует его как раньше.
    expect(all.find((t) => t.id === world.otherTableId)!.timer).toBeNull();

    // Плоский список столов отдаёт то же: касса берёт зал то одним, то другим.
    const flat = await as(token)(request(server()).get('/tables/tables')).expect(200);
    const row = (flat.body as { id: string; timer: unknown }[]).find((t) => t.id === world.assignedTableId)!;
    expect(row.timer).not.toBeNull();

    // Игра кончилась — счётчик со стола уходит.
    await as(token)(request(server()).post(`/table-time/sessions/${session.id}/stop`)).expect(201);
    const after = await as(token)(request(server()).get('/tables/floor-plan')).expect(200);
    const gone = (after.body.halls as { tables: { id: string; timer: unknown }[] }[])
      .flatMap((h) => h.tables)
      .find((t) => t.id === world.assignedTableId)!;
    expect(gone.timer).toBeNull();
  });

  it('кафе без времени стола плана зала не замечает', async () => {
    // Ни тарифа, ни сеанса: столы отдаются с timer === null у каждого.
    const plan = await as(token)(request(server()).get('/tables/floor-plan')).expect(200);
    const all = (plan.body.halls as { tables: { timer: unknown }[] }[]).flatMap((h) => h.tables);
    expect(all.length).toBeGreaterThan(0);
    expect(all.every((t) => t.timer === null)).toBe(true);
  });

  it('бронь держит стол: чужого не сажают, пока администратор не скажет', async () => {
    await priceHour();
    await fixture.prisma.reservation.create({
      data: {
        branchId: world.branchId,
        tableId: world.assignedTableId,
        customerNameSnapshot: 'Сапар',
        customerPhoneSnapshot: '+99365000000',
        guestsCount: 2,
        reservedFor: new Date(Date.now() + 30 * 60_000),
        durationMinutes: 120,
        status: 'CONFIRMED',
      },
    });

    await as(token)(request(server()).post('/table-time/sessions'))
      .send({ tableId: world.assignedTableId })
      .expect(409)
      .expect((res) => expect(String(res.body.message)).toContain('забронирован'));

    const anyway = await start(world.assignedTableId, { overrideBookingHold: true });
    expect(anyway.status).toBe('RUNNING');
  });

  it('отчёт по столам делит выручку на время и еду', async () => {
    await priceHour({ pricePerHour: 60, minMinutes: 60, roundingMinutes: 60 });
    const session = await start(world.assignedTableId);
    await as(token)(request(server()).post(`/orders/${session.orderId}/items`))
      .send({ itemType: 'DISH', dishId: world.dishId, quantity: 2 })
      .expect(201);
    await stop(session.id);

    const res = await as(token)(request(server()).get('/table-time/report')).expect(200);
    const body = res.body as {
      rows: { tableId: string; sessions: number; minutes: number; timeRevenue: string; foodRevenue: string }[];
      total: { timeRevenue: string; foodRevenue: string; revenue: string };
    };
    const row = body.rows.find((r) => r.tableId === world.assignedTableId)!;
    expect(row.sessions).toBe(1);
    expect(row.timeRevenue).toBe('60.00');
    expect(Number(row.foodRevenue)).toBeGreaterThan(0);
    expect(body.total.timeRevenue).toBe('60.00');
    expect(Number(body.total.revenue)).toBeCloseTo(
      Number(body.total.timeRevenue) + Number(body.total.foodRevenue),
      2,
    );
  });

  it('сеансы стола видны целиком: отрезки с ценой и минутами', async () => {
    await priceHour({ pricePerHour: 90, minMinutes: 30, roundingMinutes: 30 });
    const session = await start(world.assignedTableId);
    await stop(session.id);

    const res = await as(token)(
      request(server()).get('/table-time/sessions').query({ tableId: world.assignedTableId }),
    ).expect(200);
    const [row] = res.body as {
      status: string;
      minutesBilled: number;
      amount: string;
      spans: { name: string; minutes: number; pricePerHour: string; amount: string }[];
    }[];
    expect(row.status).toBe('CLOSED');
    expect(row.minutesBilled).toBe(30);
    expect(row.amount).toBe('45.00');
    expect(row.spans).toHaveLength(1);
    expect(row.spans[0].pricePerHour).toBe('90.00');
    expect(row.spans[0].minutes).toBe(30);
  });

  /// Забыли запустить игру.
  ///
  /// Обычное кафе: компания разбила пирамиду, а кассир дошёл до кассы через
  /// сорок минут. До этого поля у него было два выхода — подарить время или
  /// дописать его руками в счёт отдельной строкой, мимо отчёта по столам.
  it('игру начинают задним числом: сорок минут уже натикало', async () => {
    // Шаг четверть часа: сорок минут игры — счёт за сорок пять, как в любой
    // другой игре этого кафе. Шаг в одну минуту сделал бы тест капризным:
    // пока он идёт, натикает ещё пара секунд, и округление даст сорок одну.
    await priceHour({ pricePerHour: 60, minMinutes: 0, roundingMinutes: 15 });
    const session = await start(world.assignedTableId, { startedMinutesAgo: 40 });

    // Счётчик уже показывает сорок минут, хотя старт нажали только что.
    expect(session.minutes).toBeGreaterThanOrEqual(40);
    expect(session.minutes).toBeLessThanOrEqual(41);

    const closed = await stop(session.id);
    expect(closed.minutesBilled).toBe(45);
    expect(closed.billedAmount).toBe('45.00');

    // И деньги идут туда же, куда обычное время: в счёт стола, строкой услуги.
    const order = await bill(session.orderId);
    expect(order.serviceCharges).toHaveLength(1);
    expect(order.serviceCharges[0].nameSnapshot).toContain('45 мин');
    expect(Number(order.total)).toBe(45);
  });

  /// Минуты задним числом — это те же деньги, что ручная надбавка к счёту:
  /// без следа в журнале спросить за них будет не с кого.
  it('минуты задним числом видны в журнале', async () => {
    await priceHour({ minMinutes: 0, roundingMinutes: 1 });
    await start(world.assignedTableId, { startedMinutesAgo: 25 });

    const [event] = await fixture.prisma.orderEvent.findMany({
      where: { action: 'table_time.started' },
    });
    expect(JSON.stringify(event.details)).toContain('"startedMinutesAgo":25');
  });

  /// Лишний ноль подарил бы столу сутки игры — и счёт, который кассир
  /// заметил бы уже при оплате.
  it('опечатку в минутах отбивают: тринадцать часов назад — отказ', async () => {
    await priceHour();
    await as(token)(request(server()).post('/table-time/sessions'))
      .send({ tableId: world.assignedTableId, startedMinutesAgo: 13 * 60 })
      .expect(400);

    // Стол остался свободным: отказ ничего не открыл.
    const sessions = await fixture.prisma.tableSession.count({
      where: { tableId: world.assignedTableId },
    });
    expect(sessions).toBe(0);
  });

  /// Обычный старт не изменился: поля нет — время идёт с этой минуты.
  it('без поля игра начинается сейчас', async () => {
    await priceHour({ minMinutes: 0, roundingMinutes: 1 });
    const session = await start(world.assignedTableId);
    expect(session.minutes).toBe(0);
  });
});

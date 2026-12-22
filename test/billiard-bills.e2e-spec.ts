import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// Бильярдный стол и стол с едой — разные столы, а счёт у гостей один; один
/// из играющих уходит раньше; партии платит проигравший; за занятым столом
/// открывают второй счёт (Расул, 15 дек 2026).
describe('бильярд и счета стола', () => {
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

  const post = (path: string, body: object = {}) =>
    as(token)(request(server()).post(path)).send(body);
  const ok = async (path: string, body: object = {}) => {
    const res = await post(path, body);
    if (res.status !== 201) throw new Error(`${path}: ${res.status} ${JSON.stringify(res.body)}`);
    return res.body;
  };
  const games = async (orderId: string) =>
    (await as(token)(request(server()).get(`/table-time/orders/${orderId}`)).expect(200)).body;
  const order = (tableId: string, over: object = {}) =>
    ok('/orders', {
      orderType: 'DINE_IN',
      tableId,
      items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 2 }],
      ...over,
    });
  /** Игра началась столько минут назад. */
  const back = async (id: string, minutes: number) => {
    const t = new Date(Date.now() - minutes * 60_000 + 2_000);
    await fixture.prisma.tableSession.update({ where: { id }, data: { startedAt: t, resumedAt: t } });
  };
  const lines = async (orderId: string) =>
    (await bill(orderId)).serviceCharges
      .filter((c) => c.tableSessionId)
      .map((c) => `${c.nameSnapshot} ${c.direction === 'DISCOUNT' ? '-' : ''}${c.total.toFixed(2)}`)
      .sort();
  const table = async (id: string) =>
    (await fixture.prisma.diningTable.findUniqueOrThrow({ where: { id } })).status;
  const pay = async (orderId: string) =>
    ok(`/orders/${orderId}/payments`, {
      type: 'CASH',
      amount: Number((await bill(orderId)).total),
    });
  const hour = () => priceHour({ pricePerHour: 60, minMinutes: 0, roundingMinutes: 1 });

  it('второй счёт за занятым столом — рядом, а дозаказ идёт в первый', async () => {
    const first = await order(world.otherTableId);
    const second = await order(world.otherTableId, { newBill: true });
    expect(second.id).not.toBe(first.id);
    expect(second.tableId).toBe(world.otherTableId);

    const more = await order(world.otherTableId);
    expect(more.id).toBe(first.id);

    await pay(first.id);
    expect(await table(world.otherTableId)).toBe('OCCUPIED');
    expect((await order(world.otherTableId)).id).toBe(second.id);
    await pay(second.id);
    expect(await table(world.otherTableId)).toBe('FREE');
  });

  it('играют на одном столе, едят за другим — счёт один', async () => {
    await hour();
    const food = await order(world.otherTableId);
    const game = await start(world.assignedTableId, { orderId: food.id });
    expect(game.orderId).toBe(food.id);
    expect(await table(world.assignedTableId)).toBe('OCCUPIED');
    await back(game.id, 60);

    // Посреди игры счёт не закрыть: время бы пропало.
    for (const [path, body] of [
      ['payments', { type: 'CASH', amount: 1 }],
      ['close', { writeOffReason: 'ушли' }],
      ['cancel', { reason: 'ушли' }],
      ['bill', {}],
    ] as const) {
      const res = await post(`/orders/${food.id}/${path}`, body);
      expect([path, res.status]).toEqual([path, 409]);
      expect(res.body.message).toContain('ещё играет');
    }

    await stop(game.id);
    expect(await table(world.assignedTableId)).toBe('FREE');
    expect(await lines(food.id)).toEqual(['Время · Table 1 · 1 ч 60.00']);
    const total = Number((await bill(food.id)).total);
    expect(total).toBe(Number((await bill(food.id)).subtotal) + 60);
    await pay(food.id);
    expect((await bill(food.id)).orderStatus).toBe('CLOSED');
  });

  it('игру со своим счётом переносят на счёт стола и обратно', async () => {
    await hour();
    const game = await start(world.assignedTableId);
    await back(game.id, 30);
    const food = await order(world.otherTableId);
    await ok(`/table-time/sessions/${game.id}/bill`, { orderId: food.id });
    expect((await bill(game.orderId)).orderStatus).toBe('CANCELLED');
    expect(await table(world.assignedTableId)).toBe('OCCUPIED');

    const apart = await ok(`/table-time/sessions/${game.id}/bill`, { orderId: null });
    expect(apart.orderId).not.toBe(food.id);
    await stop(game.id);
    expect(await lines(apart.orderId)).toEqual(['Время · Table 1 · 30 мин 30.00']);
    // И после стопа — пока не заплатили.
    await ok(`/table-time/sessions/${game.id}/bill`, { orderId: food.id });
    expect(await lines(food.id)).toEqual(['Время · Table 1 · 30 мин 30.00']);
    expect((await bill(apart.orderId)).orderStatus).toBe('CANCELLED');
    expect(await table(world.assignedTableId)).toBe('FREE');
  });

  it('один ушёл раньше: половина ему, остальное — на стопе тому, кто остался', async () => {
    await hour();
    const food = await order(world.otherTableId);
    const game = await start(world.assignedTableId, { orderId: food.id });
    await back(game.id, 60);

    const item = (await bill(food.id)).items[0];
    const body = { parts: 2, lines: [{ itemId: item.id, quantity: 1 }] };
    const ask = await ok(`/table-time/orders/${food.id}/settle/preview`, body);
    expect(ask).toEqual({
      timeTotal: '60.00',
      settledTotal: '0.00',
      remaining: '60.00',
      share: '30.00',
      // Уходит один и бумага одна — то же, что касса просила раньше.
      each: '30.00',
      leaving: 1,
      bills: 1,
    });
    const { guest } = await ok(`/table-time/orders/${food.id}/settle`, body);
    expect(await lines(guest.id)).toEqual(['Время · Table 1 · 1 ч · доля 1/2 30.00']);
    const guestRow = await bill(guest.id);
    expect(Number(guestRow.total)).toBe(30 + Number(item.unitPrice));
    await ok(`/orders/${guest.id}/bill`);
    await pay(guest.id);

    const mid = await games(food.id);
    expect(mid.running).toBe(true);
    expect(mid.timeDue).toBe('30.00');
    expect(mid.settled).toMatchObject([{ name: 'Гость 1', amount: '30.00', paid: true }]);

    await back(game.id, 120);
    await stop(game.id);
    const no = (await games(food.id)).settled[0].orderNumber;
    expect(await lines(food.id)).toEqual([
      'Время · Table 1 · 2 ч 120.00',
      `Гость 1 рассчитался · счёт №${no} -30.00`,
    ]);
    expect(Number((await bill(food.id)).total)).toBe(90 + Number(item.unitPrice));
  });

  it('уходят двое разом: один чек на двоих, часы между чеками не тикают', async () => {
    await hour();
    const game = await start(world.assignedTableId, { guestsCount: 5 });
    await back(game.id, 150);

    // Играли пятеро, натикало 150. Уходят двое, бумага им нужна одна.
    const body = { parts: 5, leaving: 2, bills: 1 };
    const ask = await ok(`/table-time/orders/${game.orderId}/settle/preview`, body);
    expect(ask).toMatchObject({ remaining: '150.00', each: '30.00', share: '60.00' });

    const { guests } = await ok(`/table-time/orders/${game.orderId}/settle`, body);
    expect(guests).toHaveLength(1);
    expect(Number(guests[0].total)).toBe(60);

    await stop(game.id);
    // Остаток — троим, и ровно столько, сколько не заплатили ушедшие.
    expect(Number((await bill(game.orderId)).total)).toBe(90);
  });

  it('уходят двое и платят врозь: два чека, обоим поровну', async () => {
    await hour();
    const game = await start(world.assignedTableId, { guestsCount: 5 });
    await back(game.id, 150);

    const { guests } = await ok(`/table-time/orders/${game.orderId}/settle`, {
      parts: 5,
      leaving: 2,
      bills: 2,
    });
    expect(guests).toHaveLength(2);
    // Главное: обе бумаги одинаковые. По разу на человека второй платил бы
    // больше — часы идут, пока печатается первый чек.
    expect(guests.map((g: { total: string }) => Number(g.total))).toEqual([30, 30]);
    expect(await lines(guests[1].id)).toEqual(['Время · Table 1 · 2 ч 30 мин · доля 1/5 30.00']);

    const now = await games(game.orderId);
    expect(now.timeDue).toBe('90.00');
    expect(now.settled).toHaveLength(2);
  });

  it('сколько человек село — касса знает и без кассира', async () => {
    await hour();
    const game = await start(world.assignedTableId, { guestsCount: 4 });
    await back(game.id, 60);
    expect((await games(game.orderId)).guests).toBe(4);
  });

  it('уходит больше, чем играет, — расчёта не будет', async () => {
    await hour();
    const game = await start(world.assignedTableId, { guestsCount: 3 });
    await back(game.id, 60);
    await post(`/table-time/orders/${game.orderId}/settle`, { parts: 3, leaving: 4 }).expect(400);
    // И чеков не бывает больше, чем уходящих.
    await post(`/table-time/orders/${game.orderId}/settle`, {
      parts: 3,
      leaving: 2,
      bills: 3,
    }).expect(400);
  });

  it('счёт ушедшего отменили — доля вернулась в главный счёт', async () => {
    await hour();
    const game = await start(world.assignedTableId);
    await back(game.id, 60);
    const { guest } = await ok(`/table-time/orders/${game.orderId}/settle`, { parts: 3 });
    expect(Number(guest.total)).toBe(20);
    await stop(game.id);
    expect(Number((await bill(game.orderId)).total)).toBe(40);
    await ok(`/orders/${guest.id}/cancel`, { reason: 'ошибка' });
    expect(Number((await bill(game.orderId)).total)).toBe(60);
  });

  it('партия без сыгранного времени не записывается', async () => {
    await hour();
    const game = await start(world.assignedTableId);
    await back(game.id, 40);
    await ok(`/table-time/sessions/${game.id}/round`, { payers: ['Мурат'] });

    // Второе нажатие подряд: отрезок с прошлой отметки есть, времени в нём
    // нет. Такая партия уходила в список нулём и попадала в чек.
    await as(token)(request(server()).post(`/table-time/sessions/${game.id}/round`))
      .send({ payers: ['Аман'] })
      .expect(400);

    const now = await games(game.orderId);
    expect(now.games[0].rounds).toHaveLength(1);
  });

  it('партии: каждый платит за проигранные', async () => {
    await hour();
    const game = await start(world.assignedTableId);
    await back(game.id, 40);
    await ok(`/table-time/sessions/${game.id}/round`, { payers: ['Мурат'] });
    // Вторая партия — двадцать минут, её проиграли двое.
    const span = await fixture.prisma.tableSessionSpan.findFirstOrThrow({ where: { sessionId: game.id } });
    const shift = (d: Date) => new Date(d.getTime() - 20 * 60_000 + 2_000);
    await fixture.prisma.tableSessionSpan.update({
      where: { id: span.id },
      data: { startedAt: shift(span.startedAt), endedAt: shift(span.endedAt) },
    });
    await fixture.prisma.tableSession.update({
      where: { id: game.id },
      data: { startedAt: shift(span.startedAt), resumedAt: shift(span.endedAt) },
    });
    await ok(`/table-time/sessions/${game.id}/round`, { payers: ['Мурат', 'Аман'] });

    const now = await games(game.orderId);
    expect(now.games[0].rounds.map((r: { name: string }) => r.name)).toEqual(['Мурат', 'Мурат, Аман']);
    const owed = now.games[0].payers.filter((p: { name: string | null }) => p.name);
    // Сорок минут Мурата и по десять каждому; минута округления — туда или сюда.
    expect(owed.map((p: { name: string }) => p.name)).toEqual(['Мурат', 'Аман']);
    expect(Math.abs(Number(owed[0].due) - 50)).toBeLessThan(1);
    expect(Math.abs(Number(owed[1].due) - 10)).toBeLessThan(1);

    const { guest } = await ok(`/table-time/orders/${game.orderId}/settle`, { payer: 'Аман' });
    expect(guest.total).toBe(String(Number(owed[1].due)));
    await as(token)(request(server()).delete(`/table-time/sessions/${game.id}/round`)).expect(200);
    await ok(`/table-time/sessions/${game.id}/round`, { payers: ['Мурат', 'Аман'] });
    const done = await stop(game.id);
    const main = Number((await bill(game.orderId)).total);
    expect(main + Number(guest.total)).toBeCloseTo(Number(done.billedAmount), 2);
    expect((await lines(game.orderId)).filter((l) => l.includes('Мурат'))).toHaveLength(1);
  });

  it('цену сменили и тариф убрали посреди игры — сыгранное стоит как стоило', async () => {
    const tariff = await hour();
    const game = await start(world.assignedTableId);
    await back(game.id, 60);
    await as(token)(request(server()).patch(`/table-time/tariffs/${tariff.id}`)).send({ pricePerHour: 600 }).expect(200);
    await as(token)(request(server()).delete(`/table-time/tariffs/${tariff.id}`)).expect(200);
    expect(Number((await stop(game.id)).billedAmount)).toBeLessThan(75);
  });

  it('перенос: счёт едет за игрой, старый стол свободен, лимит не начинается заново', async () => {
    await hour();
    const game = await start(world.assignedTableId, { prepaidMinutes: 60 });
    await back(game.id, 50);
    const moved = await ok(`/table-time/sessions/${game.id}/move`, { tableId: world.otherTableId });
    expect((new Date(moved.prepaidEndsAt).getTime() - Date.now()) / 60_000).toBeLessThan(11);
    expect((await bill(game.orderId)).tableId).toBe(world.otherTableId);
    expect(await table(world.assignedTableId)).toBe('FREE');
    await start(world.assignedTableId);
  });

  it('прошлая игра не оплачена — новая компания начинает новым счётом', async () => {
    await hour();
    const first = await start(world.assignedTableId);
    await stop(first.id);
    await post('/table-time/sessions', { tableId: world.assignedTableId }).expect(409);
    const next = await start(world.assignedTableId, { newBill: true });
    expect(next.orderId).not.toBe(first.orderId);
  });

  it('один стол, два счёта: время идёт в один, второй — только еда', async () => {
    await hour();
    // Заказали, потом сели играть: время ложится в их же счёт.
    const first = await order(world.assignedTableId);
    const game = await start(world.assignedTableId);
    expect(game.orderId).toBe(first.id);
    await back(game.id, 60);
    // Дозаказ во время игры — туда же; другие люди — отдельно.
    expect((await order(world.assignedTableId)).id).toBe(first.id);
    const second = await order(world.assignedTableId, { newBill: true });
    expect((await games(second.id)).games).toEqual([]);

    // Второй счёт платят, пока первый играет: стол занят, время цело.
    await pay(second.id);
    expect((await bill(second.id)).orderStatus).toBe('CLOSED');
    expect(await table(world.assignedTableId)).toBe('OCCUPIED');
    expect((await games(first.id)).running).toBe(true);

    await stop(game.id);
    expect(await lines(second.id)).toEqual([]);
    expect(await lines(first.id)).toEqual(['Время · Table 1 · 1 ч 60.00']);
    await pay(first.id);
    expect(await table(world.assignedTableId)).toBe('FREE');
  });

  it('один стол, два счёта: играет тот, кого выбрали; ошиблись — переложили', async () => {
    await hour();
    const first = await order(world.assignedTableId);
    const second = await order(world.assignedTableId, { newBill: true });
    const game = await start(world.assignedTableId, { orderId: second.id });
    expect(game.orderId).toBe(second.id);
    await back(game.id, 30);
    await ok(`/table-time/sessions/${game.id}/bill`, { orderId: first.id });
    expect((await bill(second.id)).orderStatus).not.toBe('CANCELLED');
    await stop(game.id);
    expect(await lines(first.id)).toEqual(['Время · Table 1 · 30 мин 30.00']);
    expect(await lines(second.id)).toEqual([]);

    // Первые доиграли и ещё не заплатили, а за кий берутся вторые.
    const next = await start(world.assignedTableId, { orderId: second.id });
    expect(next.orderId).toBe(second.id);
  });

  it('один стол, два счёта: игра переезжает со своим счётом, второй остаётся', async () => {
    await hour();
    const first = await order(world.assignedTableId);
    const game = await start(world.assignedTableId);
    const second = await order(world.assignedTableId, { newBill: true });
    await ok(`/table-time/sessions/${game.id}/move`, { tableId: world.otherTableId });
    expect((await bill(first.id)).tableId).toBe(world.otherTableId);
    expect((await bill(second.id)).tableId).toBe(world.assignedTableId);
    expect(await table(world.assignedTableId)).toBe('OCCUPIED');
    expect((await order(world.assignedTableId)).id).toBe(second.id);
  });

  /// «Алтын Бильярд», 21 дек 2026: время поделили на всех, гости заплатили, а
  /// главный счёт с нулём остался открытым — ни оплатить, ни списать, стол
  /// занят, смену не закрыть.
  describe('рассчитались все', () => {
    const forty = () => priceHour({ pricePerHour: 40, minMinutes: 0, roundingMinutes: 1 });
    /** Отыграли столько минут и остановили. */
    const played = async (minutes: number) => {
      await forty();
      const game = await start(world.assignedTableId);
      await back(game.id, minutes);
      await stop(game.id);
      return game;
    };
    const settle = async (orderId: string, body: object) =>
      (await ok(`/table-time/orders/${orderId}/settle`, body)).guests as {
        id: string;
        total: string;
      }[];
    const status = async (id: string) => (await bill(id)).orderStatus;

    it('последний гость заплатил — главный счёт закрылся, стол свободен', async () => {
      const game = await played(86);
      const guests = await settle(game.orderId, { parts: 3, leaving: 3, bills: 3 });
      expect(guests.map((g) => Number(g.total))).toEqual([19.11, 19.11, 19.11]);

      await pay(guests[0].id);
      await pay(guests[1].id);
      // Третий ещё должен: его счёт могут отменить, и доля вернётся сюда.
      expect(await status(game.orderId)).toBe('OPEN');
      expect(await table(world.assignedTableId)).toBe('OCCUPIED');

      await pay(guests[2].id);
      const main = await bill(game.orderId);
      expect(main.orderStatus).toBe('CLOSED');
      expect(main.closedAt).not.toBeNull();
      expect(Number(main.writeOffAmount)).toBe(0);
      expect(await table(world.assignedTableId)).toBe('FREE');
    });

    it('делят без потерянных и лишних тыйынов', async () => {
      // 86.67 на пятерых: было 5 × 17.33 и 0.02 на столе.
      const five = await played(130);
      const ask = await ok(`/table-time/orders/${five.orderId}/settle/preview`, {
        parts: 5,
        leaving: 5,
        bills: 5,
      });
      expect(ask.share).toBe('86.67');
      const guests = await settle(five.orderId, { parts: 5, leaving: 5, bills: 5 });
      const due = guests.map((g) => Number(g.total));
      expect(due.reduce((a, b) => a + b, 0)).toBeCloseTo(86.67, 5);
      expect(Math.max(...due) - Math.min(...due)).toBeLessThan(0.011);
      expect(Number((await bill(five.orderId)).total)).toBe(0);
    });

    it('один чек на двоих — ровно счёт, а не на тыйын больше', async () => {
      const game = await played(235);
      const [both] = await settle(game.orderId, { parts: 2, leaving: 2, bills: 1 });
      expect(Number(both.total)).toBe(156.67);
      await pay(both.id);
      expect(await status(game.orderId)).toBe('CLOSED');
    });

    it('рассчитались до «Стоп» — счёт закрывается на стопе', async () => {
      await forty();
      const game = await start(world.assignedTableId);
      await back(game.id, 60);
      const guests = await settle(game.orderId, { parts: 2, leaving: 2, bills: 2 });
      for (const g of guests) await pay(g.id);
      // Часы ещё идут — закрывать рано.
      expect(await status(game.orderId)).toBe('OPEN');
      await stop(game.id);
      expect(await status(game.orderId)).toBe('CLOSED');
      expect(await table(world.assignedTableId)).toBe('FREE');
    });

    it('счёт гостя отменили — доля вернулась, главный счёт ждёт её', async () => {
      const game = await played(60);
      const [a, b] = await settle(game.orderId, { parts: 2, leaving: 2, bills: 2 });
      await pay(a.id);
      await ok(`/orders/${b.id}/cancel`, { reason: 'ошибка' });
      expect(await status(game.orderId)).toBe('OPEN');
      expect(Number((await bill(game.orderId)).total)).toBe(20);
    });

    it('ушли не все — счёт остаётся тем, кто остался', async () => {
      const game = await played(60);
      const [one] = await settle(game.orderId, { parts: 2 });
      await pay(one.id);
      expect(await status(game.orderId)).toBe('OPEN');
      expect(Number((await bill(game.orderId)).total)).toBe(20);
    });

    it('в главном счёте еда — он ждёт оплаты за неё', async () => {
      const game = await played(60);
      await order(world.assignedTableId);
      const guests = await settle(game.orderId, { parts: 2, leaving: 2, bills: 2 });
      for (const g of guests) await pay(g.id);
      const main = await bill(game.orderId);
      expect(main.items).toHaveLength(1);
      expect(main.orderStatus).not.toBe('CLOSED');
      expect(Number(main.total)).toBeGreaterThan(0);
    });

    it('рядом новая компания — её счёт и стол не трогаем', async () => {
      const game = await played(60);
      const guests = await settle(game.orderId, { parts: 2, leaving: 2, bills: 2 });
      const next = await order(world.assignedTableId, { newBill: true });
      for (const g of guests) await pay(g.id);
      expect(await status(game.orderId)).toBe('CLOSED');
      expect(await status(next.id)).not.toBe('CLOSED');
      expect(await table(world.assignedTableId)).toBe('OCCUPIED');
    });

    it('зависший счёт с нулём закрывается кнопкой «Закрыть без оплаты», без убытка', async () => {
      const game = await played(60);
      await settle(game.orderId, { parts: 2, leaving: 2, bills: 2 });
      await ok(`/orders/${game.orderId}/close`, { writeOffReason: 'разделён на гостей' });
      const main = await bill(game.orderId);
      expect(main.orderStatus).toBe('CLOSED');
      expect(Number(main.writeOffAmount)).toBe(0);
      expect(main.writeOffReason).toBeNull();
    });
  });
});

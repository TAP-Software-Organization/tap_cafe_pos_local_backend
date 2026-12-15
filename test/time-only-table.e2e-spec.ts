import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// Бильярдный стол: только часы, еда — на соседний.
///
/// Расул, 16 дек 2026: «за время платит отдельно, за еду отдельно». На плане
/// зала таких столов два — «Бильярд 1» и «Стол 1» рядом с ним: на первом
/// идут часы, на втором едят. Два счёта, два чека, и кассир их не путает.
///
/// Признак стоит на самом столе, а не выводится из тарифа: тариф заводится
/// на зал целиком, и правило «есть тариф — значит бильярд» оставило бы кафе
/// без единого стола, куда можно пробить еду. Караоке и приставка, где время
/// продаётся и едят прямо там, остаются обычными столами.
describe('стол продаётся только временем', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let token: string;

  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    await fixture.prisma.branch.update({
      where: { id: world.branchId },
      data: { sellsTableTime: true },
    });
    token = fixture.tokenFor(world.cashierCtx);
  });

  const server = () => fixture.app.getHttpServer();
  const as = (t: string) => (req: request.Test) => req.set('Authorization', `Bearer ${t}`);

  const billiard = () =>
    fixture.prisma.diningTable.update({
      where: { id: world.assignedTableId },
      data: { timeOnly: true },
    });

  it('еду на него не пробить', async () => {
    const table = await billiard();

    const res = await as(token)(request(server()).post('/orders'))
      .send({
        orderType: 'DINE_IN',
        tableId: table.id,
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
      })
      .expect(400);

    expect(res.body.message).toContain('только временем');
  });

  it('и в уже открытый счёт игры — тоже', async () => {
    const table = await billiard();
    await as(token)(request(server()).post('/table-time/tariffs'))
      .send({ name: 'День', pricePerHour: 40 })
      .expect(201);

    // Игру начать можно: её счёт открывается своим путём.
    const session = await as(token)(request(server()).post('/table-time/sessions'))
      .send({ tableId: table.id })
      .expect(201);
    const orderId = (session.body as { orderId: string }).orderId;

    await as(token)(request(server()).post(`/orders/${orderId}/items`))
      .send({ itemType: 'DISH', dishId: world.dishId, quantity: 1 })
      .expect(400);
  });

  it('планшет с такого стола заказать не может', async () => {
    const table = await billiard();

    await request(server())
      .post('/public/orders')
      .send({
        tableId: table.id,
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
      })
      .expect(400);
  });

  it('соседний стол принимает еду как обычно', async () => {
    await billiard();

    await as(token)(request(server()).post('/orders'))
      .send({
        orderType: 'DINE_IN',
        tableId: world.otherTableId,
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
      })
      .expect(201);
  });

  it('по умолчанию стол обычный', async () => {
    const res = await as(token)(request(server()).get('/tables/tables')).expect(200);
    const rows = res.body as { id: string; timeOnly: boolean }[];
    expect(rows.every((t) => t.timeOnly === false)).toBe(true);
  });

  it('признак ставится и снимается кассой', async () => {
    const on = await as(token)(
      request(server()).patch(`/tables/tables/${world.assignedTableId}`),
    )
      .send({ timeOnly: true })
      .expect(200);
    expect(on.body.timeOnly).toBe(true);

    const off = await as(token)(
      request(server()).patch(`/tables/tables/${world.assignedTableId}`),
    )
      .send({ timeOnly: false })
      .expect(200);
    expect(off.body.timeOnly).toBe(false);
  });

  describe('один тариф на зал', () => {
    // Расул, 16 дек 2026: «Создай просто 2 тарифа. VIP и Default» — одно
    // правило на все бильярдные столы зала. В том же зале стоят обычные
    // столики, и часы им считать нечего.
    const hallTariff = async () => {
      const table = await fixture.prisma.diningTable.findUniqueOrThrow({
        where: { id: world.assignedTableId },
      });
      await as(token)(request(server()).post('/table-time/tariffs'))
        .send({ name: 'Default', pricePerHour: 40, hallId: table.hallId })
        .expect(201);
      return table.hallId;
    };

    const board = async () => {
      const res = await as(token)(request(server()).get('/table-time/board')).expect(200);
      return (res.body as { items: { tableId: string; sellsTime: boolean }[] }).items;
    };

    it('часы идут бильярдному столу, а соседнему столику — нет', async () => {
      await billiard();
      await hallTariff();

      const items = await board();
      const game = items.find((i) => i.tableId === world.assignedTableId);
      const plain = items.find((i) => i.tableId === world.otherTableId);
      expect(game?.sellsTime).toBe(true);
      expect(plain?.sellsTime).toBe(false);
    });

    it('зал без размеченных столов работает как раньше — часы всем', async () => {
      await hallTariff();

      const items = await board();
      expect(items.filter((i) => i.sellsTime)).toHaveLength(items.length);
    });

    it('на обычном столике время не запустить', async () => {
      await billiard();
      await hallTariff();

      await as(token)(request(server()).post('/table-time/sessions'))
        .send({ tableId: world.otherTableId })
        .expect(400);
    });
  });
});

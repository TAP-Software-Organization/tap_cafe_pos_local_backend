import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// Отказ при создании заказа не должен оставлять за собой половину заказа.
///
/// Как это нашлось. На коробке завели пять заказов скриптом; два из них
/// касса получила с 400 и сочла несозданными, а на экране кухни их было
/// шесть. Заказ вставлялся первым, строки добавлялись циклом после, и
/// проверка, упавшая на второй строке, оставляла заказ жить: он занимал
/// стол, числился открытым и уезжал на кухню. Один такой заказ приехал с
/// одним блюдом из двух, другой — вовсе без блюд.
describe('заказ не создаётся наполовину', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let cashierToken: string;

  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    cashierToken = fixture.tokenFor(world.cashierCtx);
  });

  const server = () => fixture.app.getHttpServer();
  const MISSING_DISH = '00000000-0000-4000-8000-0000000000ff';

  const createOrder = (items: unknown[]) =>
    request(server())
      .post('/orders')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ orderType: 'DINE_IN', tableId: world.assignedTableId, items });

  it('строка, которую не приняли, не оставляет ни заказа, ни первой строки', async () => {
    const res = await createOrder([
      { itemType: 'DISH', dishId: world.dishId, quantity: 1 },
      { itemType: 'DISH', dishId: MISSING_DISH, quantity: 1 },
    ]);

    expect(res.status).toBeGreaterThanOrEqual(400);

    // Ни одного заказа вообще — ни живого, ни отменённого следом. Проверка
    // идёт до первой записи, поэтому писать нечего и отменять нечего.
    const all = await fixture.prisma.order.findMany({
      where: { branchId: world.branchId },
      include: { items: true },
    });
    expect(all).toHaveLength(0);

    // И стол свободен — заказа, который бы его занял, не было.
    const table = await fixture.prisma.diningTable.findUniqueOrThrow({
      where: { id: world.assignedTableId },
      select: { status: true },
    });
    expect(table.status).toBe('FREE');
  });

  it('комбо без comboId отбивается до того, как появится заказ', async () => {
    const res = await createOrder([
      { itemType: 'DISH', dishId: world.dishId, quantity: 1 },
      { itemType: 'COMBO' },
    ]);

    expect(res.status).toBeGreaterThanOrEqual(400);
    const count = await fixture.prisma.order.count({ where: { branchId: world.branchId } });
    expect(count).toBe(0);
  });

  it('когда все строки в порядке, заказ создаётся целиком', async () => {
    const res = await createOrder([
      { itemType: 'DISH', dishId: world.dishId, quantity: 2 },
      { itemType: 'DISH', dishId: world.altDishId, quantity: 1 },
    ]);

    expect(res.status).toBe(201);
    expect(res.body.items).toHaveLength(2);
  });
});

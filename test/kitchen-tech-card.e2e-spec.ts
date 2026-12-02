import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// Из чего готовить — карта, которую повар открывает прямо со строки.
///
/// Берётся по той же развязке, по которой склад списывает продукты: своя
/// карта у порции перебивает карту блюда, добавки несут свои. Если карта на
/// экране разойдётся со списанием, одна из двух цифр врёт, и узнают об этом
/// на инвентаризации.
describe('техкарта строки на экране кухни', () => {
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

  const orderOf = async (items: unknown[]) => {
    const res = await request(server())
      .post('/orders')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ orderType: 'DINE_IN', tableId: world.assignedTableId, items })
      .expect(201);
    return res.body;
  };

  it('отдаёт продукты блюда, без денег и без входа', async () => {
    const order = await orderOf([
      { itemType: 'DISH', dishId: world.dishId, quantity: 2 },
    ]);
    const itemId = order.items[0].id;

    const res = await request(server())
      .get(`/public/kitchen/items/${itemId}/tech-card`)
      .expect(200);

    expect(res.body.quantity).toBe(2);
    expect(res.body.lines).toHaveLength(1);
    expect(res.body.lines[0].productId).toBe(world.productId);
    // На одну порцию, а не на две: рецепт повар читает в расчёте на порцию.
    expect(Number(res.body.lines[0].qty)).toBe(1);
    expect(res.body.lines[0].unit).not.toBeNull();
    // Себестоимости здесь нет — она осталась за правом stock.view.
    expect(JSON.stringify(res.body)).not.toContain('cost');
  });

  it('добавка приносит свою карту, подписанную своим именем', async () => {
    await fixture.prisma.stockRecipeLine.create({
      data: {
        branchId: world.branchId,
        ownerKind: 'EXTRA',
        ownerId: world.extraId,
        productId: world.productId,
        grossQty: '0.25',
      },
    });

    const order = await orderOf([
      {
        itemType: 'DISH',
        dishId: world.dishId,
        quantity: 1,
        extraIds: [world.extraId],
      },
    ]);
    const itemId = order.items[0].id;

    const res = await request(server())
      .get(`/public/kitchen/items/${itemId}/tech-card`)
      .expect(200);

    expect(res.body.lines).toHaveLength(2);
    // Карта блюда идёт первой и без подписи, добавка — следом и со своей.
    expect(res.body.lines[0].partLabel).toBeNull();
    expect(res.body.lines[1].partLabel).not.toBeNull();
    expect(Number(res.body.lines[1].qty)).toBe(0.25);
  });

  it('блюдо без карты отдаёт пустой список, а не ошибку', async () => {
    await fixture.prisma.stockRecipeLine.deleteMany({
      where: { branchId: world.branchId },
    });

    const order = await orderOf([
      { itemType: 'DISH', dishId: world.dishId, quantity: 1 },
    ]);

    const res = await request(server())
      .get(`/public/kitchen/items/${order.items[0].id}/tech-card`)
      .expect(200);

    expect(res.body.lines).toEqual([]);
    expect(res.body.nameEn).toBeTruthy();
  });

  it('чужую строку не отдаёт', async () => {
    await request(server())
      .get('/public/kitchen/items/00000000-0000-4000-8000-0000000000ff/tech-card')
      .expect(404);
  });
});

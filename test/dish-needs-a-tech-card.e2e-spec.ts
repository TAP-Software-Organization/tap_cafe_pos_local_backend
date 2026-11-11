import request from 'supertest';
import { AppFixture } from './app-fixture';
import { buildWorld, TestWorld } from './seed-fixture';

/**
 * Every dish has a tech card, and now the system makes sure of it.
 *
 * The principle was already written down — `StockAvailabilityService` says
 * «in our system every dish has one» — but nothing enforced it, so a dish
 * could be added that sells without ever being deducted. The shelf then
 * drifts from the day that dish is created and nobody finds out until a
 * stocktake.
 *
 * The rule is on creation only. The dishes a cafe already has keep working:
 * refusing to sell what nobody described would close a whole menu on the day
 * stock is switched on, which card #111 already decided against.
 */
describe('a dish may not be created without a tech card', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  /// This spec makes dishes, and a dish needs a tech card pointing at a
  /// product of its own branch.
  let ingredientId: string;
  let token: string;

  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    ingredientId = await fixture.anIngredient(world.cashierCtx);
    token = fixture.tokenFor(world.cashierCtx);
  });

  const create = (body: Record<string, unknown>) =>
    request(fixture.app.getHttpServer())
      .post('/menu/dishes')
      .set('Authorization', `Bearer ${token}`)
      .send({
        nameEn: 'Plov',
        price: 50,
        categoryIds: [world.categoryId],
        kitchenStationId: world.stationId,
        ...body,
      });

  it('refuses a dish with no card at all', async () => {
    await create({}).expect(400);
    expect(await fixture.prisma.dish.count({ where: { nameEn: 'Plov' } })).toBe(0);
  });

  it('refuses an empty card', async () => {
    await create({ recipe: [] }).expect(400);
  });

  it('writes the card with the dish', async () => {
    const res = await create({
      recipe: [{ productId: ingredientId, grossQty: 250 }],
    }).expect(201);

    const lines = await fixture.prisma.stockRecipeLine.findMany({
      where: { ownerKind: 'DISH', ownerId: res.body.id },
    });
    expect(lines).toHaveLength(1);
    expect(lines[0].productId).toBe(ingredientId);
    expect(Number(lines[0].grossQty)).toBe(250);
  });

  it('refuses a card pointing at somebody else’s ingredient', async () => {
    // Another cafe's shelf, made here rather than by building a second world:
    // what matters is only that the product belongs to a different branch.
    const elsewhere = await fixture.prisma.branch.create({
      data: { tenantId: world.tenantId, name: 'Down the road', address: 'x' },
    });
    const theirs = await fixture.prisma.stockProduct.create({
      data: { branchId: elsewhere.id, tenantId: world.tenantId, nameEn: 'Rice', baseUnit: 'G' },
    });

    await create({ recipe: [{ productId: theirs.id, grossQty: 100 }] }).expect(400);
  });

  it('refuses the same ingredient twice', async () => {
    await create({
      recipe: [
        { productId: ingredientId, grossQty: 100 },
        { productId: ingredientId, grossQty: 50 },
      ],
    }).expect(400);
  });

  it('leaves no dish behind when the card is refused', async () => {
    // The dish and its card are written in one transaction, so a card the
    // branch cannot have must not leave a dish nobody asked for.
    const before = await fixture.prisma.dish.count();

    await create({
      recipe: [{ productId: world.categoryId, grossQty: 100 }],
    }).expect(400);

    expect(await fixture.prisma.dish.count()).toBe(before);
  });

  it('lets the dishes a cafe already has keep living without one', async () => {
    // Created straight in the database, the way the 284 dishes of a real
    // cafe got there before this rule existed.
    const old = await fixture.prisma.dish.create({
      data: {
        branchId: world.branchId,
        nameEn: 'Old dish',
        nameRu: 'Старое блюдо',
        nameTm: 'Köne tagam',
        price: 10,
        kitchenStationId: world.stationId,
      },
    });

    await request(fixture.app.getHttpServer())
      .patch(`/menu/dishes/${old.id}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ price: 12 })
      .expect(200);
  });
});

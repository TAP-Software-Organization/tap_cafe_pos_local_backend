import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// A dish prints where its station says, so the console has to be able to set
/// that, change it, and take it away again. "No station" is a real choice —
/// a bottle handed over at the counter needs no ticket — which means null has
/// to be a value the endpoint accepts, not an omission it ignores.
describe('routing a dish to a station', () => {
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

  const patchDish = (id: string, body: Record<string, unknown>) =>
    request(fixture.app.getHttpServer())
      .patch(`/menu/dishes/${id}`)
      .set('Authorization', `Bearer ${token}`)
      .send(body);

  const stationOf = async (id: string) =>
    (await fixture.prisma.dish.findUniqueOrThrow({ where: { id } })).kitchenStationId;

  const secondStation = () =>
    fixture.prisma.kitchenStation.create({
      data: { branchId: world.branchId, name: 'Bar' },
    });

  it('sends the dish to the station it was given', async () => {
    const bar = await fixture.prisma.kitchenStation.create({
      data: { branchId: world.branchId, name: 'Bar' },
    });

    await patchDish(world.altDishId, { kitchenStationId: bar.id }).expect(200);

    expect(await stationOf(world.altDishId)).toBe(bar.id);
  });

  it('requires a station when a dish is created', async () => {
    const body = {
      nameEn: 'Kebab',
      nameRu: 'Шашлык',
      nameTm: 'Kebap',
      price: 50,
      categoryIds: [world.categoryId],
      // This test is about the station; the tech card is what every dish
      // needs now, and leaving it out would refuse both calls for the
      // wrong reason.
      recipe: [{ productId: ingredientId, grossQty: 100 }],
    };

    await request(fixture.app.getHttpServer())
      .post('/menu/dishes')
      .set('Authorization', `Bearer ${token}`)
      .send(body)
      .expect(400);

    await request(fixture.app.getHttpServer())
      .post('/menu/dishes')
      .set('Authorization', `Bearer ${token}`)
      .send({ ...body, kitchenStationId: world.stationId })
      .expect(201);
  });

  it('moves it when the station changes', async () => {
    const bar = await secondStation();

    await patchDish(world.dishId, { kitchenStationId: bar.id }).expect(200);

    expect(await stationOf(world.dishId)).toBe(bar.id);
  });

  it('will not take a dish off its station', async () => {
    // A dish with no station is one the kitchen never sees: the ticket has
    // nowhere to print and the order still advances, with nothing on paper.
    // Moving a dish is allowed; unrouting it is not.
    await patchDish(world.dishId, { kitchenStationId: null }).expect(400);

    expect(await stationOf(world.dishId)).toBe(world.stationId);
  });

  it('leaves the routing alone when the field is not sent', async () => {
    await patchDish(world.dishId, { price: 42 }).expect(200);
    expect(await stationOf(world.dishId)).toBe(world.stationId);
  });

  it('refuses an id that is not a station of this branch', async () => {
    const otherBranch = await fixture.prisma.branch.create({
      data: { tenantId: world.tenantId, name: 'Second', address: 'x' },
    });
    const elsewhere = await fixture.prisma.kitchenStation.create({
      data: { branchId: otherBranch.id, name: 'Elsewhere' },
    });

    // A 400 rather than a 404: the dish exists, it is the reference in the
    // body that is wrong — the same answer the menu gives for a category or
    // an extra from another branch.
    const res = await patchDish(world.dishId, { kitchenStationId: elsewhere.id }).expect(400);
    expect(res.body.message).toContain('does not belong to this branch');

    await patchDish(world.dishId, { kitchenStationId: 'not-a-uuid' }).expect(400);

    expect(await stationOf(world.dishId)).toBe(world.stationId);
  });

  it('carries the station back in the listing the console reads', async () => {
    const res = await request(fixture.app.getHttpServer())
      .get('/menu/dishes')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);

    const dish = res.body.find((d: { id: string }) => d.id === world.dishId);
    expect(dish.kitchenStationId).toBe(world.stationId);
  });
});

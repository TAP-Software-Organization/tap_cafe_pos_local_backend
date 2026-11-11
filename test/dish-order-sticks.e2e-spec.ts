import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// The order an admin arranges a category in.
///
/// The column was there all along and nothing ever wrote to it, and no dish
/// query named an order at all — so Postgres returned rows however it liked,
/// the till and the guest tablet could disagree about the same category, and
/// dragging a dish in the admin changed nothing anybody else could see.
describe('the order dishes are arranged in', () => {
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

  const api = () => request(fixture.app.getHttpServer());
  const auth = <T extends request.Test>(req: T): T =>
    req.set('Authorization', `Bearer ${token}`) as T;

  const addDish = async (nameEn: string, sortOrder?: number) => {
    const res = await auth(api().post('/menu/dishes'))
      .send({
        recipe: [{ productId: ingredientId, grossQty: 100 }],
        nameEn,
        price: 10,
        categoryIds: [world.categoryId],
        kitchenStationId: world.stationId,
        ...(sortOrder === undefined ? {} : { sortOrder }),
      })
      .expect(201);
    return res.body.id as string;
  };

  const setOrder = (id: string, sortOrder: number) =>
    auth(api().patch(`/menu/dishes/${id}`)).send({ sortOrder }).expect(200);

  /// The dish names, in the order the admin list hands them back.
  const adminOrder = async () => {
    const res = await auth(api().get('/menu/dishes')).expect(200);
    return (res.body as any[]).map((d) => d.nameEn);
  };

  /// The same, as the guest tablet reads it off the catalog.
  const guestOrder = async () => {
    const res = await api().get('/public/menu/catalog').expect(200);
    const category = (res.body.categories as any[]).find(
      (c) => c.id === world.categoryId,
    );
    return (category.dishes as any[]).map((d) => d.nameEn);
  };

  it('is kept when a dish is created with one', async () => {
    await addDish('Zucchini', 0);
    await addDish('Apple', 1);

    // Not alphabetical, not insertion order by accident — the number given.
    expect(await adminOrder()).toEqual(
      expect.arrayContaining(['Zucchini', 'Apple']),
    );
    const names = await adminOrder();
    expect(names.indexOf('Zucchini')).toBeLessThan(names.indexOf('Apple'));
  });

  it('is written down when a dish is dragged somewhere else', async () => {
    const first = await addDish('Alpha', 0);
    const second = await addDish('Beta', 1);

    // What the admin does on a drag: renumber the whole category.
    await setOrder(second, 0);
    await setOrder(first, 1);

    const names = await adminOrder();
    expect(names.indexOf('Beta')).toBeLessThan(names.indexOf('Alpha'));
  });

  it('is the order the guest tablet reads, too', async () => {
    const first = await addDish('Alpha', 0);
    await addDish('Beta', 1);
    await setOrder(first, 5);

    const names = await guestOrder();
    expect(names.indexOf('Beta')).toBeLessThan(names.indexOf('Alpha'));
  });

  it('survives a refresh, which is the whole point', async () => {
    const dish = await addDish('Alpha', 0);
    await setOrder(dish, 9);

    const row = await fixture.prisma.dish.findUniqueOrThrow({
      where: { id: dish },
    });
    expect(row.sortOrder).toBe(9);
  });

  it('settles two dishes left on the same number the same way twice', async () => {
    // Otherwise the list quietly reshuffles between refreshes and reads as
    // the order not having been saved at all.
    await addDish('Beta', 3);
    await addDish('Alpha', 3);

    expect(await adminOrder()).toEqual(await adminOrder());
    const names = await adminOrder();
    expect(names.indexOf('Alpha')).toBeLessThan(names.indexOf('Beta'));
  });

  it('leaves the rest of the dish alone when only the order moves', async () => {
    // The whole reason this is its own tiny PATCH: the dish's portions and
    // extras must not be replaced because somebody dragged a row.
    const dish = await addDish('Alpha', 0);
    await auth(api().patch(`/menu/dishes/${dish}`))
      .send({ variants: [{ nameEn: 'Large', priceDelta: 5 }] })
      .expect(200);

    await setOrder(dish, 2);

    const res = await auth(api().get('/menu/dishes')).expect(200);
    const after = (res.body as any[]).find((d) => d.id === dish);
    expect(after.variants).toHaveLength(1);
    expect(after.variants[0].nameEn).toBe('Large');
  });
});

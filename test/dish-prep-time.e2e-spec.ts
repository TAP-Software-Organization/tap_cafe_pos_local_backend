import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// How long the kitchen needs for a dish, in whole minutes.
///
/// The value carries a distinction every screen downstream depends on: null
/// means nobody has timed this dish, which is not the same as "it is ready
/// instantly". A guest shown "~0 min" that nobody measured stops believing the
/// number, so an untimed dish must stay untimed rather than fall back to zero.
describe('how long a dish takes', () => {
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

  const server = () => fixture.app.getHttpServer();

  const newDish = (body: Record<string, unknown> = {}) => ({
    // Every dish needs a tech card; the world keeps one ingredient for it.
    recipe: [{ productId: ingredientId, grossQty: 100 }],
    nameEn: 'Kebab',
    nameRu: 'Шашлык',
    nameTm: 'Kebap',
    price: 50,
    categoryIds: [world.categoryId],
    kitchenStationId: world.stationId,
    ...body,
  });

  const create = (body: Record<string, unknown> = {}) =>
    request(server())
      .post('/menu/dishes')
      .set('Authorization', `Bearer ${token}`)
      .send(newDish(body));

  const patch = (id: string, body: Record<string, unknown>) =>
    request(server())
      .patch(`/menu/dishes/${id}`)
      .set('Authorization', `Bearer ${token}`)
      .send(body);

  const stored = async (id: string) =>
    (await fixture.prisma.dish.findUniqueOrThrow({ where: { id } })).prepMinutes;

  it('keeps the minutes a dish was created with', async () => {
    const res = await create({ prepMinutes: 15 }).expect(201);

    expect(res.body.prepMinutes).toBe(15);
    expect(await stored(res.body.id)).toBe(15);
  });

  it('leaves a dish nobody timed untimed, rather than calling it zero', async () => {
    const res = await create().expect(201);

    expect(res.body.prepMinutes).toBeNull();
    expect(await stored(res.body.id)).toBeNull();
  });

  it('sets it on a dish that had none', async () => {
    await patch(world.dishId, { prepMinutes: 8 }).expect(200);

    expect(await stored(world.dishId)).toBe(8);
  });

  it('takes it away again, because a wrong number is worse than none', async () => {
    await patch(world.dishId, { prepMinutes: 8 }).expect(200);

    await patch(world.dishId, { prepMinutes: null }).expect(200);

    expect(await stored(world.dishId)).toBeNull();
  });

  it('leaves it alone when the field is not in the request at all', async () => {
    await patch(world.dishId, { prepMinutes: 12 }).expect(200);

    await patch(world.dishId, { nameRu: 'Латте' }).expect(200);

    expect(await stored(world.dishId)).toBe(12);
  });

  describe('what it refuses', () => {
    it('zero — which is what a careless client sends for "unset"', async () => {
      await create({ prepMinutes: 0 }).expect(400);
      await patch(world.dishId, { prepMinutes: 0 }).expect(400);
    });

    it('a negative number', async () => {
      await create({ prepMinutes: -5 }).expect(400);
    });

    it('half a minute — the kitchen works in whole ones', async () => {
      await create({ prepMinutes: 15.5 }).expect(400);
    });

    it('a number that is not a number', async () => {
      await create({ prepMinutes: 'соон' }).expect(400);
    });

    it('longer than four hours, while four hours itself is fine', async () => {
      await create({ prepMinutes: 241 }).expect(400);
      await create({ prepMinutes: 240 }).expect(201);
    });
  });

  /// Sync writes rows straight into the table, past every DTO. So the same
  /// rule lives in the database as a CHECK — the one place a replicated row
  /// cannot go around.
  describe('the database holds the same line', () => {
    it('refuses zero written past the API', async () => {
      await expect(
        fixture.prisma.dish.update({
          where: { id: world.dishId },
          data: { prepMinutes: 0 },
        }),
      ).rejects.toThrow();
    });

    it('refuses more than four hours written past the API', async () => {
      await expect(
        fixture.prisma.dish.update({
          where: { id: world.dishId },
          data: { prepMinutes: 1000 },
        }),
      ).rejects.toThrow();
    });

    it('still allows null, which is the whole point of it being nullable', async () => {
      await fixture.prisma.dish.update({
        where: { id: world.dishId },
        data: { prepMinutes: null },
      });

      expect(await stored(world.dishId)).toBeNull();
    });
  });

  /// The kitchen screen needs one number per ticket, and the rule is the
  /// longest dish rather than the sum: a kitchen cooks a ticket in parallel,
  /// so the guest waits for the slowest thing on it, not for all of them end
  /// to end. Computed once here so every screen agrees.
  describe('what the kitchen queue makes of it', () => {
    const queue = () =>
      request(server())
        .get('/kitchen/queue')
        .set('Authorization', `Bearer ${fixture.tokenFor(world.kitchenCtx)}`);

    async function sendOrder(items: Record<string, unknown>[]) {
      const res = await request(server())
        .post('/orders')
        .set('Authorization', `Bearer ${token}`)
        .send({ orderType: 'DINE_IN', tableId: world.assignedTableId, items })
        .expect(201);
      await request(server())
        .post(`/orders/${res.body.id}/send-to-kitchen`)
        .set('Authorization', `Bearer ${token}`)
        .expect(201);
      return res.body.id as string;
    }

    it('gives a ticket the longest of its dishes, not their sum', async () => {
      await patch(world.dishId, { prepMinutes: 5 }).expect(200);
      await patch(world.altDishId, { prepMinutes: 12 }).expect(200);

      await sendOrder([
        { itemType: 'DISH', dishId: world.dishId, quantity: 1 },
        { itemType: 'DISH', dishId: world.altDishId, quantity: 1 },
      ]);

      const res = await queue().expect(200);
      expect(res.body).toHaveLength(1);
      expect(res.body[0].prepMinutes).toBe(12);
    });

    it('carries each line its own estimate', async () => {
      await patch(world.dishId, { prepMinutes: 5 }).expect(200);
      await patch(world.altDishId, { prepMinutes: 12 }).expect(200);

      await sendOrder([
        { itemType: 'DISH', dishId: world.dishId, quantity: 1 },
        { itemType: 'DISH', dishId: world.altDishId, quantity: 1 },
      ]);

      const res = await queue().expect(200);
      const minutes = (res.body[0].items as { prepMinutes: number | null }[])
        .map((i) => i.prepMinutes)
        .sort();
      expect(minutes).toEqual([12, 5]);
    });

    it('ignores the dishes nobody timed, rather than counting them as zero', async () => {
      await patch(world.dishId, { prepMinutes: 7 }).expect(200);
      // altDish stays untimed.

      await sendOrder([
        { itemType: 'DISH', dishId: world.dishId, quantity: 1 },
        { itemType: 'DISH', dishId: world.altDishId, quantity: 1 },
      ]);

      const res = await queue().expect(200);
      expect(res.body[0].prepMinutes).toBe(7);
    });

    it('leaves a ticket of untimed dishes without an estimate at all', async () => {
      await sendOrder([{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }]);

      const res = await queue().expect(200);
      expect(res.body[0].prepMinutes).toBeNull();
    });
  });
});

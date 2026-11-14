import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// Folders over categories: a shelf, not a tree.
///
/// `categories.parent_category_id` has been in both schemas since the
/// beginning and nothing ever wrote to it, so the shape it allows — a tree of
/// any depth with dishes on any node — was never ruled out. Two rules keep it
/// readable: one level, and a folder holds categories rather than dishes.
describe('folders over categories', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let token: string;

  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    token = fixture.tokenFor(world.cashierCtx);
  });

  const server = () => fixture.app.getHttpServer();
  const as = (r: request.Test) => r.set('Authorization', `Bearer ${token}`);

  const newCategory = async (nameEn: string, parentCategoryId?: string) => {
    const res = await as(request(server()).post('/menu/categories')).send({
      nameEn,
      ...(parentCategoryId ? { parentCategoryId } : {}),
    });
    return res;
  };

  it('puts a category inside another', async () => {
    const drinks = await newCategory('Drinks');
    expect(drinks.status).toBe(201);

    const coffee = await newCategory('Coffee', drinks.body.id);

    expect(coffee.status).toBe(201);
    expect(coffee.body.parentCategoryId).toBe(drinks.body.id);
  });

  it('refuses a folder inside a folder', async () => {
    // One level. Two would make every screen a tree walker.
    const drinks = await newCategory('Drinks');
    const coffee = await newCategory('Coffee', drinks.body.id);

    const beans = await newCategory('Beans', coffee.body.id);

    expect(beans.status).toBe(400);
    expect(beans.body.message).toContain('одним уровнем');
  });

  it('refuses moving a category that already holds others', async () => {
    const drinks = await newCategory('Drinks');
    await newCategory('Coffee', drinks.body.id);
    const food = await newCategory('Food');

    const moved = await as(request(server()).patch(`/menu/categories/${drinks.body.id}`)).send({
      parentCategoryId: food.body.id,
    });

    expect(moved.status).toBe(400);
  });

  it('refuses a category inside itself', async () => {
    const drinks = await newCategory('Drinks');

    const moved = await as(request(server()).patch(`/menu/categories/${drinks.body.id}`)).send({
      parentCategoryId: drinks.body.id,
    });

    expect(moved.status).toBe(400);
  });

  describe('a folder holds categories, not dishes', () => {
    /** A dish with the tech card the box now insists on. */
    const dishIn = (categoryIds: string[], name: string) =>
      as(request(server()).post('/menu/dishes')).send({
        nameEn: name,
        price: 10,
        categoryIds,
        kitchenStationId: world.stationId,
        recipe: [{ productId: world.productId, grossQty: 10 }],
      });

    it('refuses a dish on a category that holds other categories', async () => {
      const drinks = await newCategory('Drinks');
      await newCategory('Coffee', drinks.body.id);

      const res = await dishIn([drinks.body.id], 'Latte');

      expect(res.status).toBe(400);
      expect(res.body.message).toContain('В папке не может быть блюд');
    });

    it('refuses making a category a folder while it holds dishes', async () => {
      const food = await newCategory('Food');
      const made = await dishIn([food.body.id], 'Plov');
      expect(made.status).toBe(201);

      const nested = await newCategory('Rice', food.body.id);

      expect(nested.status).toBe(400);
      expect(nested.body.message).toContain('есть блюда');
    });

    it('still takes a dish on a category inside a folder', async () => {
      // The leaf is where dishes live, and that must keep working.
      const drinks = await newCategory('Drinks');
      const coffee = await newCategory('Coffee', drinks.body.id);

      const res = await dishIn([coffee.body.id], 'Latte');

      expect(res.status).toBe(201);
    });
  });
});

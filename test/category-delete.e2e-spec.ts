import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// Deleting from the menu deletes (Rasul, 24 Dec 2026).
///
/// «Delete» on a category wrote `is_active = false` — what «hide» writes — so
/// the category stayed in every management list. It now has `deleted_at`, as a
/// dish always had, and the row is kept only for the names in old orders.
describe('deleting a category or a folder', () => {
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

  const newCategory = async (nameEn: string, parentCategoryId?: string): Promise<string> =>
    (await as(request(server()).post('/menu/categories')).send({ nameEn, parentCategoryId })).body.id;
  const newDish = async (nameEn: string, categoryIds: string[]): Promise<string> => {
    const res = await as(request(server()).post('/menu/dishes')).send({
      nameEn,
      price: 10,
      categoryIds,
      kitchenStationId: world.stationId,
      recipe: [{ productId: world.productId, grossQty: 10 }],
    });
    expect(res.status).toBe(201);
    return res.body.id;
  };
  const remove = (id: string, withContents?: boolean) =>
    as(
      request(server()).delete(
        `/menu/categories/${id}${withContents === undefined ? '' : `?withContents=${withContents}`}`,
      ),
    );
  const categories = async () => (await as(request(server()).get('/menu/categories'))).body as { id: string }[];
  const dishes = async () =>
    (await as(request(server()).get('/menu/dishes'))).body as { id: string; categoryIds: string[] }[];
  const catalog = async () => JSON.stringify((await as(request(server()).get('/menu/catalog'))).body);

  it('an empty one leaves the management list; the row stays, hidden for whoever is older', async () => {
    const id = await newCategory('test');

    const res = await remove(id, false);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, deleted: true, categories: 1, dishes: 0, combos: 0 });
    expect((await categories()).map((c) => c.id)).not.toContain(id);
    const row = await fixture.prisma.category.findUniqueOrThrow({ where: { id } });
    expect(row.deletedAt).not.toBeNull();
    expect(row.isActive).toBe(false);
    // and again: gone is gone
    expect((await remove(id, true)).body).toMatchObject({ ok: true, categories: 0 });
    // «show» does not bring it back
    const shown = await as(request(server()).patch(`/menu/categories/${id}/active`)).send({ isActive: true });
    expect(shown.status).toBe(404);
  });

  it('a folder takes its categories and dishes; a dish that sits elsewhere stays there', async () => {
    const drinks = await newCategory('Drinks');
    const tea = await newCategory('Tea', drinks);
    // Swept into «Другие»: with a folder in the menu nothing stays on top.
    const soups = await newCategory('Soups');
    const green = await newDish('Green tea', [tea]);
    const shared = await newDish('Shared', [tea, soups]);

    const refused = await remove(drinks, false);
    expect(refused.status).toBe(409);
    expect(refused.body.message).toContain('блюд — 2');

    const res = await remove(drinks, true);
    expect(res.body).toEqual({ ok: true, deleted: true, categories: 2, dishes: 1, combos: 0 });

    const left = (await categories()).map((c) => c.id);
    expect(left).not.toContain(drinks);
    expect(left).not.toContain(tea);
    expect(left).toContain(soups);
    const menu = await dishes();
    expect(menu.map((d) => d.id)).not.toContain(green);
    expect(menu.find((d) => d.id === shared)?.categoryIds).toEqual([soups]);
    expect((await fixture.prisma.dish.findUniqueOrThrow({ where: { id: shared } })).categoryId).toBe(soups);
    // nothing of it is on sale either
    const selling = await catalog();
    expect(selling).not.toContain(green);
    expect(selling).not.toContain(tea);
    expect(selling).toContain(shared);
    // an old order still reads the category's name through the deleted dish
    expect((await fixture.prisma.dish.findUniqueOrThrow({ where: { id: green } })).categoryId).toBe(tea);
  });

  it('a till from before this only hides what is not empty', async () => {
    const id = await newCategory('Old till');
    const dish = await newDish('Stays', [id]);

    const res = await remove(id);

    expect(res.status).toBe(200);
    expect(res.body.deleted).toBe(false);
    const row = await fixture.prisma.category.findUniqueOrThrow({ where: { id } });
    expect(row).toMatchObject({ deletedAt: null, isActive: false });
    expect((await dishes()).map((d) => d.id)).toContain(dish);
  });

  it('a dish deleted twice keeps its date, and cannot be put back on sale', async () => {
    const id = await newDish('Gone', [await newCategory('Any')]);
    await as(request(server()).delete(`/menu/dishes/${id}`)).expect(200);
    const at = (await fixture.prisma.dish.findUniqueOrThrow({ where: { id } })).deletedAt;
    await as(request(server()).delete(`/menu/dishes/${id}`)).expect(200);
    expect((await fixture.prisma.dish.findUniqueOrThrow({ where: { id } })).deletedAt).toEqual(at);
    const back = await as(request(server()).patch(`/menu/dishes/${id}/active`)).send({ isActive: true });
    expect(back.status).toBe(404);
  });

  it('the last real folder deleted, «Другие» dissolves and the menu is flat again', async () => {
    const drinks = await newCategory('Drinks');
    await newCategory('Tea', drinks);
    const soups = await newCategory('Soups');
    expect((await fixture.prisma.category.findUniqueOrThrow({ where: { id: soups } })).parentCategoryId).not.toBeNull();

    await remove(drinks, true);

    expect((await fixture.prisma.category.findUniqueOrThrow({ where: { id: soups } })).parentCategoryId).toBeNull();
  });
});

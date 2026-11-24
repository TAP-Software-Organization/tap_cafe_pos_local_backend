import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// A menu written in the cabinet has to arrive here in its categories.
///
/// A dish's categories live in two places that nothing kept in step. A box
/// keeps membership in `dish_categories`, where a dish may sit in several; the
/// cloud has only ever had one, `dishes.category_id`, and the cabinet writes
/// nothing into the link table. Every menu typed there — or imported, which is
/// most of them — therefore reached a box with no links at all, and the box
/// read the links and nothing else.
///
/// What that looked like: the whole menu as one flat `Uncategorized` heap on
/// the till. On prod it was 161 branches of 166 and 29 442 dishes of 30 212.
/// Only the few cafes whose menu had been edited through a box had links.
describe('a menu that came from the cabinet', () => {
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

  /// Exactly what replication brings from the cloud: the column filled, the
  /// link table untouched.
  const asTheCabinetWritesIt = async (nameEn: string, categoryId: string) => {
    const dish = await fixture.prisma.dish.create({
      data: {
        branchId: world.branchId,
        kitchenStationId: world.stationId,
        categoryId,
        nameEn,
        price: 10,
      },
    });
    const links = await fixture.prisma.dishCategory.count({
      where: { dishId: dish.id },
    });
    expect(links).toBe(0);
    return dish;
  };

  const catalog = async () => {
    const res = await as(request(server()).get('/menu/catalog'));
    expect(res.status).toBe(200);
    return res.body.categories as {
      id: string;
      nameEn: string;
      dishes: { id: string }[];
    }[];
  };

  it('shows the dish in its category, not in a heap of its own', async () => {
    const dish = await asTheCabinetWritesIt('Lahmacun', world.categoryId);

    const categories = await catalog();

    const mine = categories.find((c) => c.id === world.categoryId);
    expect(mine?.dishes.map((d) => d.id)).toContain(dish.id);
    expect(categories.find((c) => c.id === 'uncategorized')).toBeUndefined();
  });

  it('still keeps a dish that belongs nowhere out of the real categories', async () => {
    // The bucket is not being removed: a dish with neither half filled is
    // genuinely uncategorized, and hiding it would lose it altogether.
    const orphan = await fixture.prisma.dish.create({
      data: {
        branchId: world.branchId,
        kitchenStationId: world.stationId,
        nameEn: 'Found in a drawer',
        price: 3,
      },
    });

    const categories = await catalog();

    const bucket = categories.find((c) => c.id === 'uncategorized');
    expect(bucket?.dishes.map((d) => d.id)).toEqual([orphan.id]);
  });

  it('the links win where there are any, and the column does not add to them', async () => {
    // A dish with links had its categories chosen on this box. The column is
    // then the older, narrower half: adding it back would put the dish into a
    // category somebody had taken it out of.
    const moved = await fixture.prisma.category.create({
      data: { branchId: world.branchId, nameEn: 'Grill' },
    });
    const dish = await asTheCabinetWritesIt('Adana', world.categoryId);
    await fixture.prisma.dishCategory.create({
      data: { dishId: dish.id, categoryId: moved.id },
    });

    const categories = await catalog();

    expect(
      categories.find((c) => c.id === moved.id)?.dishes.map((d) => d.id),
    ).toContain(dish.id);
    expect(
      categories.find((c) => c.id === world.categoryId)?.dishes.map((d) => d.id),
    ).not.toContain(dish.id);
  });

  it('a dish created here fills the cloud half too', async () => {
    // The same fault pointing the other way: the cabinet and the guest site
    // read only the column, so a dish created on a till and left out of it
    // would be uncategorized there.
    const res = await as(request(server()).post('/menu/dishes')).send({
      nameEn: 'Pide',
      price: 12,
      categoryIds: [world.categoryId],
      kitchenStationId: world.stationId,
      recipe: [{ productId: world.productId, grossQty: 1 }],
    });
    expect(res.status).toBe(201);

    const stored = await fixture.prisma.dish.findUniqueOrThrow({
      where: { id: res.body.id },
    });
    expect(stored.categoryId).toBe(world.categoryId);
  });
});

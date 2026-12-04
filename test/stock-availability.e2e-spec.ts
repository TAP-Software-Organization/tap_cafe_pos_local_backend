import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// What the kitchen can still make (card #115).
///
/// Nobody switches this. A dish is orderable while its tech card's products
/// are on the shelf, and the answer comes from the ledger every time the menu
/// is asked for — so a delivery brings the dish back without anyone
/// remembering to turn it on, and `is_active` stays the cafe's own decision.
describe('what the kitchen can still make', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let token: string;
  let milkId: string;
  let placeId: string;

  // The shortage check is off on a box unless its .env turns it on.
  beforeAll(() => { process.env.STOCK_AUTO_STOPLIST = 'on'; });
  afterAll(() => { delete process.env.STOCK_AUTO_STOPLIST; });
  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    token = fixture.tokenFor(world.cashierCtx);

    placeId = (
      await fixture.prisma.storagePlace.create({
        data: { branchId: world.branchId, warehouseId: world.warehouseId, nameEn: 'Store room', isDefault: true },
      })
    ).id;
    milkId = (
      await fixture.prisma.stockProduct.create({
        data: {
          branchId: world.branchId,
          tenantId: world.tenantId,
          nameEn: 'Milk',
          baseUnit: 'ML',
        },
      })
    ).id;
  });

  const server = () => fixture.app.getHttpServer();
  const as = (r: request.Test) => r.set('Authorization', `Bearer ${token}`);

  /** A tech card: one product, this much of it per portion. */
  const recipe = (ownerKind: 'DISH' | 'EXTRA', ownerId: string, grossQty: number) =>
    fixture.prisma.stockRecipeLine.create({
      data: { branchId: world.branchId, ownerKind, ownerId, productId: milkId, grossQty },
    });

  /** What sync would have carried up from a delivery, or a sale taking it away. */
  const move = (qty: number) =>
    fixture.prisma.stockMovement.create({
      data: {
        id: crypto.randomUUID(),
        branchId: world.branchId,
        storagePlaceId: placeId,
        productId: milkId,
        qtyDelta: qty,
        valueDelta: qty > 0 ? qty / 100 : 0,
        reason: qty > 0 ? 'PURCHASE' : 'WASTE',
        sourceKind: qty > 0 ? 'PURCHASE_LINE' : 'WASTE',
        sourceId: crypto.randomUUID(),
        occurredAt: new Date(),
      },
    });

  /** The catalogue only carries a combo that sits in a category. */
  const inCategory = () =>
    fixture.prisma.comboCategory.create({
      data: { comboId: world.comboId, categoryId: world.categoryId },
    });

  type Dish = { id: string; nameEn: string; isAvailable: boolean; extras: { nameEn: string; isAvailable: boolean }[] };

  const catalog = async () => {
    const res = await as(request(server()).get('/menu/catalog')).expect(200);
    const dishes: Dish[] = res.body.categories.flatMap((c: any) => c.dishes ?? []);
    const combos: any[] = res.body.categories.flatMap((c: any) => c.combos ?? []);
    return {
      dish: (name: string) => dishes.find((d) => d.nameEn === name)!,
      combo: (name: string) => combos.find((c) => c.nameEn === name),
      dishes,
    };
  };

  it('sells everything while the box has the check switched off (the default)', async () => {
    await recipe('DISH', world.dishId, 200);
    await move(150);
    delete process.env.STOCK_AUTO_STOPLIST;
    try {
      expect((await catalog()).dish('Latte').isAvailable).toBe(true);
    } finally {
      process.env.STOCK_AUTO_STOPLIST = 'on';
    }
  });

  describe('a dish whose product has run out', () => {
    it('is still on the menu and no longer orderable', async () => {
      await recipe('DISH', world.dishId, 200);
      await move(150);

      const { dish } = await catalog();

      // Visible on purpose: staff asking "why is it gone" is worse than
      // seeing it greyed with a reason.
      expect(dish('Latte')).toBeDefined();
      expect(dish('Latte').isAvailable).toBe(false);
    });

    it('comes back on its own when a delivery lands', async () => {
      await recipe('DISH', world.dishId, 200);
      await move(150);
      expect((await catalog()).dish('Latte').isAvailable).toBe(false);

      // Through the real door: receiving writes through the ledger, which is
      // what tells the menu its last answer is stale.
      await as(
        request(server())
          .post('/stock/receive')
          .send({ lines: [{ productId: milkId, quantity: 1000, unitPrice: 0.01 }] }),
      ).expect(201);

      // Nothing was switched on: the ledger's answer changed, and that is
      // the whole feature.
      expect((await catalog()).dish('Latte').isAvailable).toBe(true);
    });

    it('never touches the flag the cafe owns', async () => {
      await recipe('DISH', world.dishId, 200);
      await move(150);
      await catalog();

      const dish = await fixture.prisma.dish.findUniqueOrThrow({ where: { id: world.dishId } });
      // `is_active` is a person's decision — the menu switch, or the cook
      // saying it has run out. Stock must never write it.
      expect(dish.isActive).toBe(true);
    });
  });

  describe('the threshold', () => {
    it('counts exactly one portion as enough', async () => {
      await recipe('DISH', world.dishId, 200);
      await move(200);

      expect((await catalog()).dish('Latte').isAvailable).toBe(true);
    });

    it('counts one short of a portion as not enough', async () => {
      await recipe('DISH', world.dishId, 200);
      await move(199);

      // 199 ml against a 200 ml card is not «there is milk», it is «no latte».
      expect((await catalog()).dish('Latte').isAvailable).toBe(false);
    });
  });

  it('leaves a dish nobody has written a tech card for alone', async () => {
    await move(-500);

    // Every dish is supposed to have one, but a cafe that has not finished
    // filling the catalogue must not have its whole menu closed on the day
    // stock is switched on.
    expect((await catalog()).dish('Latte').isAvailable).toBe(true);
  });

  it('judges a semi-finished good as itself, not as what it was made of', async () => {
    const broth = await fixture.prisma.stockProduct.create({
      data: { branchId: world.branchId, tenantId: world.tenantId, nameEn: 'Broth', baseUnit: 'ML' },
    });
    // The soup needs broth; the broth has a card of its own made of milk.
    await fixture.prisma.stockRecipeLine.create({
      data: { branchId: world.branchId, ownerKind: 'DISH', ownerId: world.dishId, productId: broth.id, grossQty: 300 },
    });
    await fixture.prisma.stockRecipeLine.create({
      data: { branchId: world.branchId, ownerKind: 'PRODUCT', ownerId: broth.id, productId: milkId, grossQty: 100 },
    });
    await move(100000);

    // Plenty of milk, no broth: boiling a new pot is the cook's job, and the
    // system may not pretend the soup exists because its ingredients do.
    expect((await catalog()).dish('Latte').isAvailable).toBe(false);
  });

  it('stops offering an add-on it has nothing to make', async () => {
    await recipe('EXTRA', world.extraId, 50);

    const { dish } = await catalog();

    // «Double cheese» is food too — the report of theory against actual
    // drifts quietly when it is sold without being deducted.
    const extra = dish('Latte').extras.find((e) => e.nameEn === 'Oat milk');
    expect(extra?.isAvailable).toBe(false);
  });

  it('calls a combo off when a slot nobody can fill is required', async () => {
    await inCategory();
    await fixture.prisma.comboSlot.update({
      where: { id: world.comboSlotId },
      data: { isRequired: true },
    });
    // Both dishes in the one required slot are made of milk there is none of.
    await recipe('DISH', world.dishId, 200);
    await fixture.prisma.stockRecipeLine.create({
      data: { branchId: world.branchId, ownerKind: 'DISH', ownerId: world.altDishId, productId: milkId, grossQty: 200 },
    });

    const { combo } = await catalog();

    expect(combo('Morning set')?.isAvailable).toBe(false);
  });

  it('keeps a combo while one option in the slot can still be made', async () => {
    await inCategory();
    await fixture.prisma.comboSlot.update({
      where: { id: world.comboSlotId },
      data: { isRequired: true },
    });
    await recipe('DISH', world.dishId, 200);

    const { combo } = await catalog();

    // Espresso has no card and is still makeable, so the set stands.
    expect(combo('Morning set')?.isAvailable).toBe(true);
  });
});

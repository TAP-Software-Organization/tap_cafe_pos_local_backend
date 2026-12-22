import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// Фудкост рядом с блюдом в списке на кассе (Расул, 17 дек 2026: «на экране
/// управления, когда видишь список блюд, там было видно фудкост этого
/// блюда»). Та же цифра, что кабинет показывает в «Меню» с 16 декабря.
describe('фудкост блюда для кассы', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let token: string;
  let placeId: string;

  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());

  const server = () => fixture.app.getHttpServer();

  /// Приход: сколько и на какую сумму. Средняя цена закупки — отсюда.
  const arrival = (productId: string, qty: number, value: number) =>
    fixture.prisma.stockMovement.create({
      data: {
        id: randomUUID(),
        branchId: world.branchId,
        storagePlaceId: placeId,
        productId,
        qtyDelta: qty,
        valueDelta: value,
        reason: 'PURCHASE',
        sourceKind: 'PURCHASE_LINE',
        sourceId: randomUUID(),
        occurredAt: new Date(),
      },
    });

  const product = async (nameEn: string, baseUnit = 'G') =>
    (
      await fixture.prisma.stockProduct.create({
        data: { branchId: world.branchId, tenantId: world.tenantId, nameEn, baseUnit: baseUnit as never },
      })
    ).id;

  const recipeLine = (ownerKind: string, ownerId: string, productId: string, grossQty: number) =>
    fixture.prisma.stockRecipeLine.create({
      data: { branchId: world.branchId, ownerKind: ownerKind as never, ownerId, productId, grossQty, netQty: grossQty },
    });

  const costs = async (tok = token) =>
    (
      await request(server())
        .get('/stock/dish-costs')
        .set('Authorization', `Bearer ${tok}`)
        .expect(200)
    ).body as { id: string; cost: string | null; foodCostPercent: string | null; hasTechCard: boolean; variants: any[] }[];

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    token = fixture.tokenFor(world.cashierCtx);
    placeId = (
      await fixture.prisma.storagePlace.create({
        data: { branchId: world.branchId, warehouseId: world.warehouseId, nameEn: 'Kitchen', isDefault: true },
      })
    ).id;
  });

  it('считает себестоимость и долю от цены блюда', async () => {
    // Мясо: 1000 г на 50 — пять копеек за грамм. В блюде 100 г, значит 5.00
    // при цене блюда 10 — половина цены.
    const meat = await product('Meat');
    await arrival(meat, 1000, 50);
    await recipeLine('DISH', world.dishId, meat, 100);

    const rows = await costs();
    const dish = rows.find((r) => r.id === world.dishId)!;
    expect(dish.hasTechCard).toBe(true);
    expect(Number(dish.cost)).toBe(5);
    expect(Number(dish.foodCostPercent)).toBe(50);
  });

  /// Ноль читался бы как «блюдо из воздуха», поэтому молчим.
  it('блюдо без техкарты молчит, а не показывает ноль', async () => {
    const bare = await fixture.prisma.dish.create({
      data: {
        branchId: world.branchId,
        kitchenStationId: world.stationId,
        nameEn: 'Bare',
        price: 10,
      } as never,
    });

    const dish = (await costs()).find((r) => r.id === bare.id)!;
    expect(dish.hasTechCard).toBe(false);
    expect(dish.cost).toBeNull();
    expect(dish.foodCostPercent).toBeNull();
  });

  /// Карта есть, а продукт ни разу не покупали: цифра есть, и она ноль —
  /// это другая беда, и чинится она приходом, а не техкартой.
  it('карта есть, закупок нет — ноль, но техкарта засчитана', async () => {
    const meat = await product('Meat');
    await recipeLine('DISH', world.dishId, meat, 100);

    const dish = (await costs()).find((r) => r.id === world.dishId)!;
    expect(dish.hasTechCard).toBe(true);
    expect(Number(dish.cost)).toBe(0);
    expect(Number(dish.foodCostPercent)).toBe(0);
  });

  it('у размера своя карта — свой фудкост', async () => {
    const meat = await product('Meat');
    await arrival(meat, 1000, 50);
    await recipeLine('DISH', world.dishId, meat, 100);
    const big = await fixture.prisma.dishVariant.create({
      data: { dishId: world.dishId, nameEn: 'Big', priceDelta: 10, sortOrder: 1 },
    });
    // Большая порция: 300 г, 15.00 при цене 20 — три четверти цены.
    await recipeLine('DISH_SIZE', big.id, meat, 300);

    const dish = (await costs()).find((r) => r.id === world.dishId)!;
    const size = dish.variants.find((v: any) => v.id === big.id)!;
    expect(size.hasOwnRecipe).toBe(true);
    expect(Number(size.cost)).toBe(15);
    expect(Number(size.foodCostPercent)).toBe(75);
  });

  it('размер без своей карты готовится по карте блюда', async () => {
    const meat = await product('Meat');
    await arrival(meat, 1000, 50);
    await recipeLine('DISH', world.dishId, meat, 100);
    const big = await fixture.prisma.dishVariant.create({
      data: { dishId: world.dishId, nameEn: 'Big', priceDelta: 10, sortOrder: 1 },
    });

    const dish = (await costs()).find((r) => r.id === world.dishId)!;
    const size = dish.variants.find((v: any) => v.id === big.id)!;
    expect(size.hasOwnRecipe).toBe(false);
    // Та же себестоимость, но цена выше — доля меньше.
    expect(Number(size.cost)).toBe(5);
    expect(Number(size.foodCostPercent)).toBe(25);
  });

  /// Расул, 11 дек 2026: администратор меню склада не видит. Себестоимость —
  /// складская цифра, и через список блюд её тоже не отдают.
  /// Право на эту ручку проверяет stock-needs-stock-rights.spec: он
  /// перебирает все методы контроллера и падает, если складскую цифру
  /// открыли по menu.manage.


  /// Выключенное блюдо тоже стоит денег, и выключают его как раз тогда, когда
  /// решают, что с ним делать (Расул, 21 дек 2026).
  it('у выключенного блюда фудкост виден', async () => {
    const meat = await product('Meat');
    await arrival(meat, 1000, 50);
    await recipeLine('DISH', world.dishId, meat, 100);
    await fixture.prisma.dish.update({
      where: { id: world.dishId },
      data: { isActive: false },
    });

    const dish = (await costs()).find((r) => r.id === world.dishId)!;
    expect(dish.hasTechCard).toBe(true);
    expect(Number(dish.foodCostPercent)).toBe(50);
  });

  /// А удалённого блюда в меню уже нет — и в списке ему не место.
  it('удалённое блюдо в список не попадает', async () => {
    await fixture.prisma.dish.update({
      where: { id: world.dishId },
      data: { deletedAt: new Date() },
    });

    expect((await costs()).find((r) => r.id === world.dishId)).toBeUndefined();
  });
});

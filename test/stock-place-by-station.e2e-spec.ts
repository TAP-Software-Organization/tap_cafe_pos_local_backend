import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// С какой полки уходит проданное (Расул, 17 дек 2026).
///
/// Списание шло со «склада по умолчанию» на весь филиал. У «Алтына» это
/// Кухня, и кофе зерновой — вещь, которая отродясь лежала в баре, — ушёл в
/// минус на кухне: 52 списания по 18 позициям, все до одного с кухонной
/// полки, барная не менялась никогда.
///
/// Теперь склад у станции: блюдо, которое готовит бар, списывается с
/// барного склада. Станция без склада и строка без станции берут склад
/// филиала по умолчанию — ровно прежнее поведение.
describe('склад, с которого уходит проданное', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let token: string;
  let kitchen: string;
  let bar: string;
  let barStation: string;
  let coffee: string;
  let barDish: string;

  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    token = fixture.tokenFor(world.cashierCtx);

    const kitchenPlace = await fixture.prisma.storagePlace.create({
      data: { branchId: world.branchId, warehouseId: world.warehouseId, nameEn: 'Kitchen', isDefault: true },
    });
    kitchen = kitchenPlace.id;
    const barPlace = await fixture.prisma.storagePlace.create({
      data: { branchId: world.branchId, warehouseId: world.warehouseId, nameEn: 'Bar', isDefault: false },
    });
    bar = barPlace.id;

    const station = await fixture.prisma.kitchenStation.create({
      data: { branchId: world.branchId, name: 'Bar', storagePlaceId: bar },
    });
    barStation = station.id;

    const beans = await fixture.prisma.stockProduct.create({
      data: { branchId: world.branchId, tenantId: world.tenantId, nameEn: 'Coffee beans', baseUnit: 'G' },
    });
    coffee = beans.id;

    const dish = await fixture.prisma.dish.create({
      data: {
        branchId: world.branchId,
        categoryId: world.categoryId,
        nameEn: 'Espresso',
        price: 20,
        kitchenStationId: barStation,
      },
    });
    barDish = dish.id;
    await fixture.prisma.stockRecipeLine.create({
      data: { branchId: world.branchId, ownerKind: 'DISH', ownerId: barDish, productId: coffee, grossQty: 20 },
    });
  });

  const server = () => fixture.app.getHttpServer();
  const auth = (r: request.Test) => r.set('Authorization', `Bearer ${token}`);

  /** Приход `qty` на названную полку. */
  const receive = (productId: string, qty: number, placeId: string) =>
    fixture.prisma.stockMovement.create({
      data: {
        id: crypto.randomUUID(),
        branchId: world.branchId,
        storagePlaceId: placeId,
        productId,
        qtyDelta: qty,
        valueDelta: qty / 100,
        reason: 'PURCHASE',
        sourceKind: 'PURCHASE_LINE',
        sourceId: crypto.randomUUID(),
        occurredAt: new Date(),
      },
    });

  /** Продать эти строки и оплатить счёт целиком. */
  const sellAndPay = async (items: Record<string, unknown>[]) => {
    const created = await auth(request(server()).post('/orders'))
      .send({ orderType: 'TAKEAWAY', items })
      .expect(201);
    const orderId = created.body.id as string;
    const total = Number(created.body.total);
    await auth(request(server()).post(`/orders/${orderId}/payments`))
      .send({ type: 'CASH', amount: total, givenAmount: total })
      .expect(201);
    return orderId;
  };

  const sales = (productId: string) =>
    fixture.prisma.stockMovement.findMany({
      where: { branchId: world.branchId, productId, reason: 'SALE' },
    });

  it('блюдо бара списывается с барной полки, а не с кухонной', async () => {
    await receive(coffee, 1000, bar);

    await sellAndPay([{ itemType: 'DISH', dishId: barDish, quantity: 2 }]);

    const rows = await sales(coffee);
    expect(rows).toHaveLength(1);
    expect(rows[0].storagePlaceId).toBe(bar);
    expect(Number(rows[0].qtyDelta)).toBe(-40);

    // На кухне кофе не трогали — там его никогда и не было.
    const onKitchen = await fixture.prisma.stockMovement.aggregate({
      where: { productId: coffee, storagePlaceId: kitchen },
      _sum: { qtyDelta: true },
    });
    expect(Number(onKitchen._sum.qtyDelta ?? 0)).toBe(0);
  });

  it('станция без склада списывает со склада филиала, как было раньше', async () => {
    await fixture.prisma.kitchenStation.update({
      where: { id: barStation },
      data: { storagePlaceId: null },
    });
    await receive(coffee, 1000, kitchen);

    await sellAndPay([{ itemType: 'DISH', dishId: barDish, quantity: 1 }]);

    const rows = await sales(coffee);
    expect(rows).toHaveLength(1);
    expect(rows[0].storagePlaceId).toBe(kitchen);
  });

  it('в одном счёте бар и кухня расходятся по своим полкам', async () => {
    await receive(coffee, 1000, bar);

    // Блюдо мира готовит кухонная станция, и его продукт лежит на кухне.
    await sellAndPay([
      { itemType: 'DISH', dishId: barDish, quantity: 1 },
      { itemType: 'DISH', dishId: world.dishId, quantity: 1 },
    ]);

    const barRows = await sales(coffee);
    expect(barRows).toHaveLength(1);
    expect(barRows[0].storagePlaceId).toBe(bar);

    const kitchenRows = await sales(world.productId);
    expect(kitchenRows.length).toBeGreaterThan(0);
    for (const row of kitchenRows) expect(row.storagePlaceId).toBe(kitchen);
  });
});

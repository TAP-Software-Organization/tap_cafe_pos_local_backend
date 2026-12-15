import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// Заготовка не уходит ниже нуля (Расул, 15 дек 2026).
///
/// Полуфабрикат списывается собой, пока он есть на полке. Когда кухня не
/// успела записать варку, в минус уходит не соус, а то, из чего его делают:
/// отчёт «-480 г соуса при полном ведре майонеза» не говорит кладовщику
/// ничего, а «-480 г майонеза» говорит, что приход не внесён.
describe('заготовки в минус не уходят', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let token: string;
  let placeId: string;
  let sauceId: string;
  let mayoId: string;
  let paprikaId: string;

  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    token = fixture.tokenFor(world.cashierCtx);

    const place = await fixture.prisma.storagePlace.create({
      data: { branchId: world.branchId, warehouseId: world.warehouseId, nameEn: 'Kitchen', isDefault: true },
    });
    placeId = place.id;

    const make = (nameEn: string, plannedYield?: number) =>
      fixture.prisma.stockProduct.create({
        data: {
          branchId: world.branchId,
          tenantId: world.tenantId,
          nameEn,
          baseUnit: 'G',
          ...(plannedYield ? { plannedYield } : {}),
        },
      });
    mayoId = (await make('Mayonnaise')).id;
    paprikaId = (await make('Paprika')).id;
    // Пикантный соус: 1040 г выхода из 800 г майонеза и 300 г паприки.
    sauceId = (await make('Spicy sauce', 1040)).id;
    for (const [productId, grossQty] of [
      [mayoId, 800],
      [paprikaId, 300],
    ] as const) {
      await fixture.prisma.stockRecipeLine.create({
        data: { branchId: world.branchId, ownerKind: 'PRODUCT', ownerId: sauceId, productId, grossQty },
      });
    }

    // Техкарту подопытного блюда пишет сам тест.
    await fixture.prisma.stockRecipeLine.deleteMany({ where: { ownerKind: 'DISH', ownerId: world.dishId } });
    await fixture.prisma.stockRecipeLine.create({
      data: { branchId: world.branchId, ownerKind: 'DISH', ownerId: world.dishId, productId: sauceId, grossQty: 104 },
    });
  });

  const server = () => fixture.app.getHttpServer();

  const receive = (productId: string, qty: number) =>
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

  const sellAndPay = async (quantity = 1) => {
    const created = await request(server())
      .post('/orders')
      .set('Authorization', `Bearer ${token}`)
      .send({ orderType: 'TAKEAWAY', items: [{ itemType: 'DISH', dishId: world.dishId, quantity }] })
      .expect(201);
    const orderId = created.body.id as string;
    const total = Number(created.body.total);
    await request(server())
      .post(`/orders/${orderId}/payments`)
      .set('Authorization', `Bearer ${token}`)
      .send({ type: 'CASH', amount: total, givenAmount: total })
      .expect(201);
    return orderId;
  };

  const balance = async (productId: string) => {
    const agg = await fixture.prisma.stockMovement.aggregate({
      where: { productId },
      _sum: { qtyDelta: true },
    });
    return Number(agg._sum.qtyDelta ?? 0);
  };

  it('соуса нет — уходит его состав, сам соус остаётся нулём', async () => {
    await sellAndPay(1);

    expect(await balance(sauceId)).toBe(0);
    expect(await balance(mayoId)).toBe(-80);
    expect(await balance(paprikaId)).toBe(-30);
  });

  it('соус сварен — уходит он сам, состав не трогаем', async () => {
    await receive(sauceId, 1040);

    await sellAndPay(1);

    expect(await balance(sauceId)).toBe(936);
    expect(await balance(mayoId)).toBe(0);
    expect(await balance(paprikaId)).toBe(0);
  });

  it('соуса меньше, чем нужно — остаток с полки, недостача составом', async () => {
    await receive(sauceId, 52);

    await sellAndPay(1);

    expect(await balance(sauceId)).toBe(0);
    expect(await balance(mayoId)).toBe(-40);
    expect(await balance(paprikaId)).toBe(-15);
  });

  it('две порции в одном счёте не списывают одни и те же граммы дважды', async () => {
    await receive(sauceId, 104);

    await sellAndPay(2);

    expect(await balance(sauceId)).toBe(0);
    expect(await balance(mayoId)).toBe(-80);
    expect(await balance(paprikaId)).toBe(-30);
  });

  it('повторное закрытие ничего не пересчитывает', async () => {
    const orderId = await sellAndPay(1);
    const before = await fixture.prisma.stockMovement.count({ where: { branchId: world.branchId } });

    // Платёж отменили и приняли снова: списание зовётся второй раз, а остаток
    // заготовки уже другой — пересчёт насчитал бы состав поверх списанного.
    const payment = await fixture.prisma.orderPayment.findFirstOrThrow({ where: { orderId } });
    await request(server())
      .post(`/payments/${payment.id}/void`)
      .set('Authorization', `Bearer ${token}`)
      .expect(201);
    const order = await fixture.prisma.order.findUniqueOrThrow({ where: { id: orderId } });
    await request(server())
      .post(`/orders/${orderId}/payments`)
      .set('Authorization', `Bearer ${token}`)
      .send({ type: 'CASH', amount: Number(order.total), givenAmount: Number(order.total) })
      .expect(201);

    expect(await fixture.prisma.stockMovement.count({ where: { branchId: world.branchId } })).toBe(before);
    expect(await balance(mayoId)).toBe(-80);
  });
});

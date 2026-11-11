import { randomUUID } from 'node:crypto';

import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// A big portion takes more off the shelf (card #131).
///
/// Until now every size of a dish deducted the same, because a sale read the
/// dish's tech card and nothing else. The size is now written on the line as
/// an id — the names beside it are a receipt's snapshot, and matching a
/// recipe by name would switch recipes the day a cafe renames a portion.
describe('a dish sold in sizes', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let token: string;
  let riceId: string;
  let smallId: string;
  let largeId: string;

  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    token = fixture.tokenFor(world.cashierCtx);

    const place = await fixture.prisma.storagePlace.create({
      data: { branchId: world.branchId, warehouseId: world.warehouseId, nameEn: 'Store room', isDefault: true },
    });
    riceId = (
      await fixture.prisma.stockProduct.create({
        data: { branchId: world.branchId, tenantId: world.tenantId, nameEn: 'Rice', baseUnit: 'G' },
      })
    ).id;
    await fixture.prisma.stockMovement.create({
      data: {
        id: crypto.randomUUID(),
        branchId: world.branchId,
        storagePlaceId: place.id,
        productId: riceId,
        qtyDelta: 100000,
        valueDelta: 480,
        reason: 'PURCHASE',
        sourceKind: 'PURCHASE_LINE',
        sourceId: crypto.randomUUID(),
        occurredAt: new Date(),
      },
    });

    smallId = (
      await fixture.prisma.dishVariant.create({
        data: { dishId: world.dishId, nameEn: 'Small', priceDelta: 0, sortOrder: 0 },
      })
    ).id;
    largeId = (
      await fixture.prisma.dishVariant.create({
        data: { dishId: world.dishId, nameEn: 'Large', priceDelta: 20, sortOrder: 1 },
      })
    ).id;

    // The dish's own card: what a plain portion takes.
    await fixture.prisma.stockRecipeLine.create({
      data: {
        branchId: world.branchId,
        ownerKind: 'DISH',
        ownerId: world.dishId,
        productId: riceId,
        grossQty: 250,
      },
    });
  });

  const server = () => fixture.app.getHttpServer();
  const as = (r: request.Test) => r.set('Authorization', `Bearer ${token}`);

  const sizeCard = (variantId: string, grossQty: number) =>
    fixture.prisma.stockRecipeLine.create({
      data: {
        branchId: world.branchId,
        ownerKind: 'DISH_SIZE',
        ownerId: variantId,
        productId: riceId,
        grossQty,
      },
    });

  /** Sell one and pay it: closing the bill is what deducts. */
  const sell = async (items: Record<string, unknown>[]) => {
    const order = await as(request(server()).post('/orders'))
      .send({ orderType: 'TAKEAWAY', items })
      .expect(201);
    const total = Number(order.body.total);
    await as(request(server()).post(`/orders/${order.body.id}/payments`))
      .send({ type: 'CASH', amount: total, givenAmount: total })
      .expect(201);
    return order.body.id as string;
  };

  const sellSize = (variantId: string) =>
    sell([{ itemType: 'DISH', dishId: world.dishId, variantId, quantity: 1 }]);

  const taken = async () => {
    const agg = await fixture.prisma.stockMovement.aggregate({
      where: { productId: riceId, reason: 'SALE' },
      _sum: { qtyDelta: true },
    });
    return Number(agg._sum.qtyDelta ?? 0);
  };

  it('writes which size was sold on the line', async () => {
    await sellSize(largeId);

    const item = await fixture.prisma.orderItem.findFirstOrThrow();
    expect(item.variantId).toBe(largeId);
    // The name is still snapshotted for the receipt and the ticket.
    expect(item.variantName).toBe('Large');
  });

  it('takes the big portion by its own card', async () => {
    await sizeCard(largeId, 350);

    await sellSize(largeId);

    expect(await taken()).toBe(-350);
  });

  it('takes the small portion by its own card, in the same order', async () => {
    await sizeCard(smallId, 180);
    await sizeCard(largeId, 350);

    await sellSize(smallId);

    // The bug this card is about: both sizes used to take 250 g.
    expect(await taken()).toBe(-180);
  });

  it('falls back to the dish card for a size nobody has written one for', async () => {
    await sizeCard(largeId, 350);

    await sellSize(smallId);

    // A cafe fills its size cards in over time; the dish's card is what the
    // rest of them keep deducting meanwhile.
    expect(await taken()).toBe(-250);
  });

  it('does not add the two cards together', async () => {
    await sizeCard(largeId, 350);

    await sellSize(largeId);

    // The size card replaces the dish's: a large plov is 350 g of rice, not
    // 250 plus 350. That decision is written on card #131.
    expect(await taken()).toBe(-350);
  });

  it('keeps deducting a dish sold in one size by its own card', async () => {
    // Card first, then the dish: the database checks the pair at COMMIT.
    const plainId = randomUUID();
    await fixture.prisma.stockRecipeLine.create({
      data: {
        branchId: world.branchId,
        ownerKind: 'DISH',
        ownerId: plainId,
        productId: riceId,
        grossQty: 10,
      },
    });
    const plain = await fixture.prisma.dish.create({
      data: {
        id: plainId,
        branchId: world.branchId,
        nameEn: 'Tea',
        nameRu: 'Чай',
        nameTm: 'Çaý',
        price: 5,
        kitchenStationId: world.stationId,
      },
    });

    await sell([{ itemType: 'DISH', dishId: plain.id, quantity: 1 }]);

    expect(await taken()).toBe(-10);
  });
});

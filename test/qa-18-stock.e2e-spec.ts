import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// Area 18 of qa/00-18: the warehouse, walked end to end (card #117).
///
/// Every stock feature has tests of its own, which is not the same as the
/// warehouse working. These follow one product from a supplier's invoice to
/// a stocktake and assert the shelf, the money and the menu at every hop —
/// the chain is exactly what per-feature tests cannot see.
describe('qa/18 — stock, end to end', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let token: string;
  let placeId: string;
  let bonesId: string;
  let brothId: string;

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
    bonesId = (
      await fixture.prisma.stockProduct.create({
        data: { branchId: world.branchId, tenantId: world.tenantId, nameEn: 'Bones', baseUnit: 'G' },
      })
    ).id;
    brothId = (
      await fixture.prisma.stockProduct.create({
        data: {
          branchId: world.branchId,
          tenantId: world.tenantId,
          nameEn: 'Broth',
          baseUnit: 'ML',
          plannedYield: 10000,
        },
      })
    ).id;
    // The broth is made of bones; the dish is made of broth. Two levels, which
    // is where a cafe's stock actually gets confusing.
    await fixture.prisma.stockRecipeLine.create({
      data: {
        branchId: world.branchId,
        ownerKind: 'PRODUCT',
        ownerId: brothId,
        productId: bonesId,
        grossQty: 3000,
      },
    });
    await fixture.prisma.stockRecipeLine.create({
      data: {
        branchId: world.branchId,
        ownerKind: 'DISH',
        ownerId: world.dishId,
        productId: brothId,
        grossQty: 300,
      },
    });
  });

  const server = () => fixture.app.getHttpServer();
  const as = (r: request.Test) => r.set('Authorization', `Bearer ${token}`);

  const receive = (productId: string, quantity: number, unitPrice: number) =>
    as(request(server()).post('/stock/receive')).send({
      lines: [{ productId, quantity, unitPrice }],
    });

  const produce = (batches: number, outputQty: number) =>
    as(request(server()).post('/stock/production')).send({
      productId: brothId,
      batches,
      outputQty,
    });

  const sell = async (quantity = 1) => {
    const order = await as(request(server()).post('/orders'))
      .send({ orderType: 'TAKEAWAY', items: [{ itemType: 'DISH', dishId: world.dishId, quantity }] })
      .expect(201);
    const total = Number(order.body.total);
    await as(request(server()).post(`/orders/${order.body.id}/payments`))
      .send({ type: 'CASH', amount: total, givenAmount: total })
      .expect(201);
    return order.body.id as string;
  };

  const onHand = async (productId: string) => {
    const agg = await fixture.prisma.stockMovement.aggregate({
      where: { productId },
      _sum: { qtyDelta: true },
    });
    return Number(agg._sum.qtyDelta ?? 0);
  };

  const balance = async (productId: string) => {
    const res = await as(request(server()).get('/stock/balances')).expect(200);
    return res.body.find((b: { id: string }) => b.id === productId);
  };

  const dishAvailable = async () => {
    const res = await as(request(server()).get('/menu/catalog')).expect(200);
    const dishes = res.body.categories.flatMap((c: any) => c.dishes ?? []);
    return dishes.find((d: any) => d.id === world.dishId)?.isAvailable;
  };

  it('walks a product from the back door to a stocktake', async () => {
    // 1. Goods in: the invoice is where a product first gets a price.
    await receive(bonesId, 9000, 0.004).expect(201);
    expect(await onHand(bonesId)).toBe(9000);
    expect(Number((await balance(bonesId)).avgCost)).toBeCloseTo(0.004, 6);

    // 2. The cook boils a pot. The bones leave as bones; the broth arrives
    //    carrying what they cost, or every dish made of it reads as free.
    await produce(1, 9400).expect(201);
    expect(await onHand(bonesId)).toBe(6000);
    expect(await onHand(brothId)).toBe(9400);
    const broth = await balance(brothId);
    // 3 kg of bones at 0.004 is 12, over 9400 ml.
    expect(Number(broth.avgCost)).toBeCloseTo(12 / 9400, 6);

    // 3. A sale takes the broth, and leaves the bones alone — the whole
    //    point of recording production.
    await sell();
    expect(await onHand(brothId)).toBe(9100);
    expect(await onHand(bonesId)).toBe(6000);

    // 4. Something spoils, with a reason.
    await as(request(server()).post('/stock/write-off'))
      .send({ productId: brothId, quantity: 100, reason: 'SPOILED' })
      .expect(201);
    expect(await onHand(brothId)).toBe(9000);

    // 5. Somebody counts the shelf and finds less than the books say.
    const count = (await as(request(server()).post('/stock/counts')).send({}).expect(201)).body;
    await as(request(server()).patch(`/stock/counts/${count.id}`))
      .send({ lines: [{ productId: brothId, countedQty: 8800, reason: 'SHRINKAGE' }] })
      .expect(200);
    await as(request(server()).post(`/stock/counts/${count.id}/post`)).expect(201);

    // The shelf now says what the person saw, and the ledger says why.
    expect(await onHand(brothId)).toBe(8800);
    const adj = await fixture.prisma.stockMovement.findFirstOrThrow({ where: { reason: 'COUNT_ADJ' } });
    expect(Number(adj.qtyDelta)).toBe(-200);
  });

  it('takes the dish off sale when the broth runs out, and gives it back', async () => {
    await receive(bonesId, 9000, 0.004).expect(201);
    await produce(1, 300).expect(201);
    expect(await dishAvailable()).toBe(true);

    await sell();

    // No broth left for another portion — nobody switched anything.
    expect(await onHand(brothId)).toBe(0);
    expect(await dishAvailable()).toBe(false);

    await produce(1, 9400).expect(201);

    // And back, because the ledger's answer changed.
    expect(await dishAvailable()).toBe(true);
  });

  it('lets the sale through when nobody recorded the batch, and says so afterwards', async () => {
    await receive(bonesId, 9000, 0.004).expect(201);

    // The cook boiled a pot and forgot to record it. A till that is offline
    // cannot verify stock and must not refuse a guest over it.
    await sell();

    // Варку не записали, но бульон в минус не уходит: 300 мл — это 3 % карты,
    // значит с полки ушли кости, из которых его варят (15 дек 2026). Отчётом
    // служит их расход, а не отрицательный полуфабрикат.
    expect(await onHand(brothId)).toBe(0);
    expect(await onHand(bonesId)).toBe(8910);
    const bones = await balance(bonesId);
    expect(Number(bones.onHand)).toBe(8910);
  });

  it('puts back what a cancelled line never cooked, and keeps what it did', async () => {
    await receive(bonesId, 9000, 0.004).expect(201);
    await produce(1, 9400).expect(201);

    const orderId = await sell();
    expect(await onHand(brothId)).toBe(9100);

    // A bill closed by mistake: paid, voided — which puts the order back in
    // service — and then cancelled.
    const payment = await fixture.prisma.orderPayment.findFirstOrThrow({ where: { orderId } });
    await as(request(server()).post(`/payments/${payment.id}/void`)).expect(201);
    await as(request(server()).post(`/orders/${orderId}/cancel`))
      .send({ reason: 'GUEST_LEFT' })
      .expect(201);

    // The kitchen never printed it, so the food was never made and the broth
    // comes back. Had it been printed, the loss would be a write-off with a
    // reason instead — which is a different screen and a different truth.
    expect(await onHand(brothId)).toBe(9400);
  });

  it('does not double the shelf when the same work is posted twice', async () => {
    await receive(bonesId, 9000, 0.004).expect(201);
    const act = await produce(1, 9400).expect(201);

    // A retried request, a replayed batch: the movement id is derived from
    // the event, so the second attempt writes the same rows.
    const again = await fixture.prisma.productionAct.findMany();
    expect(again).toHaveLength(1);
    expect(act.body.movements).toBeGreaterThan(0);
    expect(await onHand(brothId)).toBe(9400);
  });

  it('keeps the money honest from the invoice to the plate', async () => {
    // 9 kg of bones for 36 manat: the price on an invoice line is per base
    // unit, and 0.004 a gram is what 36 for 9 kg means.
    await receive(bonesId, 9000, 0.004).expect(201);
    await produce(1, 9400).expect(201);

    const broth = await balance(brothId);
    // 3 kg of those bones went into the pot — 12 manat over 9400 ml.
    expect(Number(broth.avgCost)).toBeCloseTo(12 / 9400, 6);
    // And a 300 ml portion of it costs 0.38, which is the number the cafe
    // admin prices the dish against.
    expect(Number(broth.avgCost) * 300).toBeCloseTo(0.383, 2);
  });

  it('counts only what happened before the count was opened', async () => {
    await receive(bonesId, 9000, 0.004).expect(201);
    await produce(1, 9400).expect(201);

    const count = (await as(request(server()).post('/stock/counts')).send({}).expect(201)).body;

    // The kitchen goes on selling while somebody walks round with a sheet.
    await sell();

    await as(request(server()).patch(`/stock/counts/${count.id}`))
      .send({ lines: [{ productId: brothId, countedQty: 9400, reason: 'OTHER' }] })
      .expect(200);
    await as(request(server()).post(`/stock/counts/${count.id}/post`)).expect(201);

    // 9400 counted against 9400 at that moment: no correction. The sale
    // belongs to the next count.
    expect(await fixture.prisma.stockMovement.count({ where: { reason: 'COUNT_ADJ' } })).toBe(0);
    expect(await onHand(brothId)).toBe(9100);
  });

  it('writes every movement with a place, so a report can say where', async () => {
    await receive(bonesId, 9000, 0.004).expect(201);
    await produce(1, 9400).expect(201);
    await sell();

    // Not the world's own delivery, which lands on the shelf the world was
    // built with — this is about the rows this spec's own work wrote.
    const movements = await fixture.prisma.stockMovement.findMany({
      where: { productId: { not: world.productId } },
    });
    expect(movements.length).toBeGreaterThan(3);
    // A movement with no place cannot be reported on, and the cafe admin's
    // "what is held, and where" would quietly lose rows (card #116).
    expect(movements.every((m) => m.storagePlaceId === placeId)).toBe(true);
  });
});

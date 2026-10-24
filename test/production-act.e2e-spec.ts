import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// The cook records a batch: ingredients out, the semi-finished good in
/// (card #130).
///
/// Without it, broth boiled in the morning and sold as soup all day leaves
/// the stock of bones wrong until the last bowl is sold, and a pot that was
/// made but not sold is counted nowhere at all.
describe('recording what the kitchen made', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let token: string;
  let bonesId: string;
  let brothId: string;

  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    token = fixture.tokenFor(world.cashierCtx);

    await fixture.prisma.storagePlace.create({
      data: { branchId: world.branchId, warehouseId: world.warehouseId, nameEn: 'Kitchen', isDefault: true },
    });
    const bones = await fixture.prisma.stockProduct.create({
      data: { branchId: world.branchId, tenantId: world.tenantId, nameEn: 'Bones', baseUnit: 'G' },
    });
    bonesId = bones.id;
    const broth = await fixture.prisma.stockProduct.create({
      data: {
        branchId: world.branchId,
        tenantId: world.tenantId,
        nameEn: 'Broth',
        baseUnit: 'ML',
        plannedYield: 10000,
      },
    });
    brothId = broth.id;
    await fixture.prisma.stockRecipeLine.create({
      data: {
        branchId: world.branchId,
        ownerKind: 'PRODUCT',
        ownerId: brothId,
        productId: bonesId,
        grossQty: 3000,
      },
    });
  });

  const server = () => fixture.app.getHttpServer();
  const as = (r: request.Test) => r.set('Authorization', `Bearer ${token}`);

  const balance = async (productId: string) => {
    const agg = await fixture.prisma.stockMovement.aggregate({
      where: { productId },
      _sum: { qtyDelta: true },
    });
    return Number(agg._sum.qtyDelta ?? 0);
  };

  /** Bones arrive on an invoice, so they have a cost to carry into the pot. */
  const stockBones = async (qty: number, value: number) => {
    await fixture.prisma.stockMovement.create({
      data: {
        id: crypto.randomUUID(),
        branchId: world.branchId,
        storagePlaceId: (await fixture.prisma.storagePlace.findFirstOrThrow()).id,
        productId: bonesId,
        qtyDelta: qty,
        valueDelta: value,
        reason: 'PURCHASE',
        sourceKind: 'PURCHASE_LINE',
        sourceId: crypto.randomUUID(),
        occurredAt: new Date(),
      },
    });
  };

  it('offers what the kitchen can make, with its recipe and what is on hand', async () => {
    const res = await as(request(server()).get('/stock/producibles')).expect(200);

    expect(res.body).toHaveLength(1);
    expect(res.body[0].nameEn).toBe('Broth');
    expect(Number(res.body[0].plannedYield)).toBe(10000);
    expect(res.body[0].recipe).toHaveLength(1);
    expect(res.body[0].recipe[0].name).toBe('Bones');
    expect(Number(res.body[0].recipe[0].grossQty)).toBe(3000);
  });

  it('takes the ingredients and puts the batch on the shelf', async () => {
    await stockBones(9000, 36);

    await as(
      request(server()).post('/stock/production').send({ productId: brothId, outputQty: 10000 }),
    ).expect(201);

    expect(await balance(bonesId)).toBe(9000 - 3000);
    expect(await balance(brothId)).toBe(10000);
  });

  it('believes the cook over the recipe when the pot is weighed', async () => {
    await stockBones(9000, 36);

    // The recipe says 10 litres; 9.4 came out. The ledger takes what happened.
    await as(
      request(server()).post('/stock/production').send({ productId: brothId, outputQty: 9400 }),
    ).expect(201);

    expect(await balance(brothId)).toBe(9400);
    const act = await fixture.prisma.productionAct.findFirstOrThrow();
    // 3 kg of bones at 36 for 9 kg = 12 — and a short yield makes the litre
    // dearer, rather than inventing broth that was never there.
    expect(Number(act.inputCost)).toBeCloseTo(12, 2);
    expect(Number(act.outputQty)).toBe(9400);
  });

  it('counts two batches twice', async () => {
    await stockBones(9000, 36);

    await as(
      request(server())
        .post('/stock/production')
        .send({ productId: brothId, batches: 2, outputQty: 20000 }),
    ).expect(201);

    expect(await balance(bonesId)).toBe(9000 - 6000);
    expect(await balance(brothId)).toBe(20000);
  });

  it('refuses a batch that yielded nothing, and says what to do instead', async () => {
    const res = await as(
      request(server()).post('/stock/production').send({ productId: brothId, outputQty: 0 }),
    ).expect(400);

    expect(String(res.body.message)).toMatch(/write the ingredients off/i);
    expect(await balance(bonesId)).toBe(0);
  });

  it('lets the ingredients go negative rather than refuse the cook', async () => {
    // Nothing was received yet — the invoice has not been typed in, or the
    // box was offline when it was. The pot still got made.
    await as(
      request(server()).post('/stock/production').send({ productId: brothId, outputQty: 10000 }),
    ).expect(201);

    expect(await balance(bonesId)).toBe(-3000);
    expect(await balance(brothId)).toBe(10000);
  });

  it('carries what the batch cost onto the batch itself', async () => {
    // 9 kg of bones for 36 manat, 3 kg into the pot: the broth arrives worth
    // 12. Without it the broth is free, and every dish made of it reads as
    // costing nothing at all.
    await stockBones(9000, 36);

    await as(
      request(server()).post('/stock/production').send({ productId: brothId, outputQty: 10000 }),
    ).expect(201);

    const arrival = await fixture.prisma.stockMovement.findFirstOrThrow({
      where: { productId: brothId, reason: 'PRODUCTION_IN' },
    });
    expect(Number(arrival.valueDelta)).toBeCloseTo(12, 2);
  });

  it('records who made it and when', async () => {
    await as(
      request(server()).post('/stock/production').send({ productId: brothId, outputQty: 10000 }),
    ).expect(201);

    const act = await fixture.prisma.productionAct.findFirstOrThrow();
    expect(act.createdBy).toBe(world.cashierCtx.userId);
    expect(act.producedAt).toBeInstanceOf(Date);
  });
});

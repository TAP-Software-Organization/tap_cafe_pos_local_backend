import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// What a cafe does with stock besides selling it (card #114): looking at it,
/// throwing it away, and carrying it from one place to another.
describe('what the branch holds, loses and moves', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let token: string;
  let storeId: string;
  let kitchenId: string;
  let riceId: string;

  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    token = fixture.tokenFor(world.cashierCtx);

    storeId = (
      await fixture.prisma.storagePlace.create({
        data: { branchId: world.branchId, warehouseId: world.warehouseId, nameEn: 'Store room', isDefault: true },
      })
    ).id;
    kitchenId = (
      await fixture.prisma.storagePlace.create({
        data: { branchId: world.branchId, warehouseId: world.warehouseId, nameEn: 'Kitchen' },
      })
    ).id;
    riceId = (
      await fixture.prisma.stockProduct.create({
        data: {
          branchId: world.branchId,
          tenantId: world.tenantId,
          nameEn: 'Rice',
          baseUnit: 'G',
          minQty: 5000,
        },
      })
    ).id;
  });

  const server = () => fixture.app.getHttpServer();
  const as = (r: request.Test) => r.set('Authorization', `Bearer ${token}`);

  /** Rice arrives in the store room, priced. */
  const stock = (qty: number, value: number, placeId = storeId) =>
    fixture.prisma.stockMovement.create({
      data: {
        id: crypto.randomUUID(),
        branchId: world.branchId,
        storagePlaceId: placeId,
        productId: riceId,
        qtyDelta: qty,
        valueDelta: value,
        reason: 'PURCHASE',
        sourceKind: 'PURCHASE_LINE',
        sourceId: crypto.randomUUID(),
        occurredAt: new Date(),
      },
    });

  const at = async (placeId: string) => {
    const agg = await fixture.prisma.stockMovement.aggregate({
      where: { productId: riceId, storagePlaceId: placeId },
      _sum: { qtyDelta: true },
    });
    return Number(agg._sum.qtyDelta ?? 0);
  };

  describe('what is on hand', () => {
    it('adds the movements up and prices them', async () => {
      await stock(50000, 240);

      const res = await as(request(server()).get('/stock/balances')).expect(200);

      const rice = res.body.find((p: any) => p.nameEn === 'Rice');
      expect(Number(rice.onHand)).toBe(50000);
      expect(Number(rice.avgCost)).toBeCloseTo(0.0048, 6);
      expect(Number(rice.value)).toBeCloseTo(240, 2);
      expect(rice.low).toBe(false);
    });

    it('says when something is under the minimum the cafe set', async () => {
      await stock(4000, 20);

      const res = await as(request(server()).get('/stock/balances')).expect(200);

      // 4 kg against a 5 kg minimum: somebody has to order more.
      expect(res.body.find((p: any) => p.nameEn === 'Rice').low).toBe(true);
    });

    it('does not call a product low when nobody asked to be warned', async () => {
      const salt = await fixture.prisma.stockProduct.create({
        data: { branchId: world.branchId, tenantId: world.tenantId, nameEn: 'Salt', baseUnit: 'G' },
      });

      const res = await as(request(server()).get('/stock/balances')).expect(200);

      expect(res.body.find((p: any) => p.id === salt.id).low).toBe(false);
    });
  });

  describe('writing something off', () => {
    it('takes it off the shelf with the reason attached', async () => {
      await stock(50000, 240);

      await as(
        request(server())
          .post('/stock/write-off')
          .send({ productId: riceId, quantity: 2000, reason: 'SPOILED', note: 'Fridge died' }),
      ).expect(201);

      const move = await fixture.prisma.stockMovement.findFirstOrThrow({
        where: { reason: 'WASTE' },
      });
      expect(Number(move.qtyDelta)).toBe(-2000);
      // The reason is the whole value of recording it: without it the cafe
      // cannot tell a power cut from theft.
      expect(move.wasteReason).toBe('SPOILED');
      expect(move.note).toBe('Fridge died');
      expect(move.createdBy).toBe(world.cashierCtx.userId);
    });

    it('refuses a write-off with no reason', async () => {
      await stock(50000, 240);

      await as(
        request(server()).post('/stock/write-off').send({ productId: riceId, quantity: 2000 }),
      ).expect(400);

      expect(await at(storeId)).toBe(50000);
    });

    it('lets a cafe write off what the books say it does not have', async () => {
      // The arrival may not be typed in yet. The mince is still in the bin.
      await as(
        request(server())
          .post('/stock/write-off')
          .send({ productId: riceId, quantity: 1000, reason: 'EXPIRED' }),
      ).expect(201);

      expect(await at(storeId)).toBe(-1000);
    });
  });

  describe('moving it between places', () => {
    it('writes both halves as one event', async () => {
      await stock(50000, 240);

      await as(
        request(server())
          .post('/stock/transfer')
          .send({ productId: riceId, quantity: 20000, fromPlaceId: storeId, toPlaceId: kitchenId }),
      ).expect(201);

      expect(await at(storeId)).toBe(30000);
      expect(await at(kitchenId)).toBe(20000);

      const moves = await fixture.prisma.stockMovement.findMany({
        where: { sourceKind: 'TRANSFER' },
        orderBy: { sourceSeq: 'asc' },
      });
      // One event, two rows, one identity: the pair cannot be half-written or
      // written twice.
      expect(moves).toHaveLength(2);
      expect(moves[0].sourceId).toBe(moves[1].sourceId);
      expect(moves.map((m) => m.reason)).toEqual(['TRANSFER_OUT', 'TRANSFER_IN']);
    });

    it('refuses a move to where it already is', async () => {
      await stock(50000, 240);

      const res = await as(
        request(server())
          .post('/stock/transfer')
          .send({ productId: riceId, quantity: 100, fromPlaceId: storeId, toPlaceId: storeId }),
      ).expect(400);

      expect(String(res.body.message)).toMatch(/changes nothing/i);
      expect(await at(storeId)).toBe(50000);
    });

    it('leaves the branch total alone', async () => {
      await stock(50000, 240);

      await as(
        request(server())
          .post('/stock/transfer')
          .send({ productId: riceId, quantity: 20000, fromPlaceId: storeId, toPlaceId: kitchenId }),
      ).expect(201);

      // Carrying a sack across the yard is not a purchase and not a loss.
      const res = await as(request(server()).get('/stock/balances')).expect(200);
      expect(Number(res.body.find((p: any) => p.nameEn === 'Rice').onHand)).toBe(50000);
    });

    it('leaves what the stock is worth alone', async () => {
      await stock(50000, 240);

      await as(
        request(server())
          .post('/stock/transfer')
          .send({ productId: riceId, quantity: 20000, fromPlaceId: storeId, toPlaceId: kitchenId }),
      ).expect(201);

      // Average cost is value-in over quantity-in. An arrival carrying no
      // value is an arrival that cost nothing, so a transfer written as one
      // would make the rice cheaper every time the kitchen fetched a sack.
      const res = await as(request(server()).get('/stock/balances')).expect(200);
      const rice = res.body.find((p: any) => p.nameEn === 'Rice');
      expect(Number(rice.avgCost)).toBeCloseTo(0.0048, 6);
      expect(Number(rice.value)).toBeCloseTo(240, 2);
    });

    it('carries the value with the quantity, both halves', async () => {
      await stock(50000, 240);

      await as(
        request(server())
          .post('/stock/transfer')
          .send({ productId: riceId, quantity: 20000, fromPlaceId: storeId, toPlaceId: kitchenId }),
      ).expect(201);

      const moves = await fixture.prisma.stockMovement.findMany({
        where: { sourceKind: 'TRANSFER' },
        orderBy: { sourceSeq: 'asc' },
      });
      // 20 000 g at 0.0048 is 96, out of one place and into the other.
      expect(Number(moves[0].valueDelta)).toBeCloseTo(-96, 2);
      expect(Number(moves[1].valueDelta)).toBeCloseTo(96, 2);
    });
  });
});

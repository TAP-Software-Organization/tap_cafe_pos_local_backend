import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// Walking round with a sheet (card #115).
///
/// A count is the only thing that tells a cafe what it actually has;
/// everything else is what the books believe. What matters is that the
/// difference between the two is written once, with a reason, and is never
/// quietly recomputed afterwards.
describe('a stocktake', () => {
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
        data: { branchId: world.branchId, tenantId: world.tenantId, nameEn: 'Rice', baseUnit: 'G' },
      })
    ).id;
  });

  const server = () => fixture.app.getHttpServer();
  const as = (r: request.Test) => r.set('Authorization', `Bearer ${token}`);

  /** Stock that arrived at a moment of its own. */
  const arrived = (qty: number, value: number, at = new Date(), placeId = storeId) =>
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
        occurredAt: at,
      },
    });

  const start = async (body: Record<string, unknown> = {}) => {
    const res = await as(request(server()).post('/stock/counts')).send(body).expect(201);
    return res.body;
  };

  const save = (id: string, lines: Record<string, unknown>[]) =>
    as(request(server()).patch(`/stock/counts/${id}`)).send({ lines });

  const post = (id: string) => as(request(server()).post(`/stock/counts/${id}/post`));

  const onHand = async () => {
    const agg = await fixture.prisma.stockMovement.aggregate({
      where: { productId: riceId },
      _sum: { qtyDelta: true },
    });
    return Number(agg._sum.qtyDelta ?? 0);
  };

  describe('the sheet', () => {
    it('offers every product with what the books say', async () => {
      await arrived(50000, 240);

      const count = await start();

      const rice = count.lines.find((l: any) => l.productId === riceId);
      expect(Number(rice.expectedQty)).toBe(50000);
      expect(rice.countedQty ?? null).toBeNull();
    });

    it('counts one place alone when asked to', async () => {
      await arrived(50000, 240, new Date(), storeId);
      await arrived(3000, 15, new Date(), kitchenId);

      const count = await start({ storagePlaceId: kitchenId });

      // The bar at midnight, the store room on Monday: a cafe counts the
      // place it is standing in.
      const rice = count.lines.find((l: any) => l.productId === riceId);
      expect(Number(rice.expectedQty)).toBe(3000);
    });
  });

  describe('posting it', () => {
    it('writes the difference as one movement, with its reason', async () => {
      await arrived(50000, 240);
      const count = await start();

      await save(count.id, [
        { productId: riceId, countedQty: 48000, reason: 'SHRINKAGE', note: 'dust in the sack' },
      ]).expect(200);
      await post(count.id).expect(201);

      const move = await fixture.prisma.stockMovement.findFirstOrThrow({
        where: { reason: 'COUNT_ADJ' },
      });
      expect(Number(move.qtyDelta)).toBe(-2000);
      // 2 kg of 50 kg bought for 240 is 9.60 of value that walked away.
      expect(Number(move.valueDelta)).toBeCloseTo(-9.6, 2);
      expect(move.sourceKind).toBe('COUNT_LINE');
      expect(await onHand()).toBe(48000);
    });

    it('refuses a correction nobody explained', async () => {
      await arrived(50000, 240);
      const count = await start();

      await save(count.id, [{ productId: riceId, countedQty: 48000 }]).expect(200);
      const res = await post(count.id).expect(400);

      // A count with no reason overwrites a number and teaches the cafe
      // nothing about why it keeps happening.
      expect(String(res.body.message)).toMatch(/reason/i);
      expect(await onHand()).toBe(50000);
    });

    it('writes nothing for a product that agreed', async () => {
      await arrived(50000, 240);
      const count = await start();

      await save(count.id, [{ productId: riceId, countedQty: 50000 }]).expect(200);
      await post(count.id).expect(201);

      expect(await fixture.prisma.stockMovement.count({ where: { reason: 'COUNT_ADJ' } })).toBe(0);
      // Still recorded as counted and agreed — that is the audit.
      const line = await fixture.prisma.stockCountLine.findFirstOrThrow();
      expect(Number(line.diffQty)).toBe(0);
    });

    it('measures against the moment it was counted, not the moment it was typed', async () => {
      await arrived(50000, 240);
      const count = await start();

      // The kitchen goes on selling while somebody counts — and on a box
      // there is no lock the till, the cloud and the tablets all share.
      await fixture.prisma.stockMovement.create({
        data: {
          id: crypto.randomUUID(),
          branchId: world.branchId,
          storagePlaceId: storeId,
          productId: riceId,
          qtyDelta: -250,
          reason: 'SALE',
          sourceKind: 'ORDER_ITEM',
          sourceId: crypto.randomUUID(),
          occurredAt: new Date(Date.now() + 60_000),
        },
      });

      await save(count.id, [{ productId: riceId, countedQty: 50000, reason: 'OTHER' }]).expect(200);
      await post(count.id).expect(201);

      // 50 000 counted against 50 000 at that moment: no difference. The sale
      // that happened afterwards belongs to the next count, not this one.
      expect(await fixture.prisma.stockMovement.count({ where: { reason: 'COUNT_ADJ' } })).toBe(0);
      expect(await onHand()).toBe(49750);
    });

    it('keeps the difference it was posted with when an old invoice turns up later', async () => {
      await arrived(50000, 240);
      const count = await start();
      await save(count.id, [{ productId: riceId, countedQty: 48000, reason: 'MISPOSTED' }]).expect(200);
      await post(count.id).expect(201);

      // Somebody types in Friday's delivery on Monday.
      await arrived(10000, 48, new Date(Date.now() - 3 * 24 * 3600_000));

      const line = await fixture.prisma.stockCountLine.findFirstOrThrow();
      // Monday's count is not rewritten. The late invoice surfaces as a
      // difference on the next count, where a person can still act on it.
      expect(Number(line.expectedQty)).toBe(50000);
      expect(Number(line.diffQty)).toBe(-2000);
    });

    it('will not be posted twice', async () => {
      await arrived(50000, 240);
      const count = await start();
      await save(count.id, [{ productId: riceId, countedQty: 48000, reason: 'SHRINKAGE' }]).expect(200);
      await post(count.id).expect(201);

      await post(count.id).expect(400);

      expect(await fixture.prisma.stockMovement.count({ where: { reason: 'COUNT_ADJ' } })).toBe(1);
      expect(await onHand()).toBe(48000);
    });

    it('refuses an empty count', async () => {
      const count = await start();

      await post(count.id).expect(400);
    });
  });

  describe('the sheet a till sends', () => {
    it('replaces what was there, so a reconnecting till cannot double a line', async () => {
      await arrived(50000, 240);
      const count = await start();

      await save(count.id, [{ productId: riceId, countedQty: 10 }]).expect(200);
      await save(count.id, [{ productId: riceId, countedQty: 48000, reason: 'SHRINKAGE' }]).expect(200);

      expect(await fixture.prisma.stockCountLine.count({ where: { countId: count.id } })).toBe(1);
      await post(count.id).expect(201);
      expect(await onHand()).toBe(48000);
    });

    it('refuses the same product twice in one sheet', async () => {
      const count = await start();

      await save(count.id, [
        { productId: riceId, countedQty: 1 },
        { productId: riceId, countedQty: 2 },
      ]).expect(400);
    });

    it('cannot be edited once posted', async () => {
      await arrived(50000, 240);
      const count = await start();
      await save(count.id, [{ productId: riceId, countedQty: 48000, reason: 'OTHER' }]).expect(200);
      await post(count.id).expect(201);

      // Correcting a posted count would mean rewriting a movement, and a
      // movement is written once (R10). The way to fix a bad count is to
      // count again.
      await save(count.id, [{ productId: riceId, countedQty: 1 }]).expect(400);
    });
  });

  describe('список проведённых пересчётов', () => {
    /// Пересчёт — единственное место, где человек правит книгу рукой, поэтому
    /// список нужен как доказательство: когда, где, сколько разошлось и кто
    /// считал (Расул, 15 дек 2026).
    it('говорит, сколько строк разошлось и кто считал', async () => {
      await arrived(50000, 200);
      const sheet = await start();
      await save(sheet.id, [
        { productId: riceId, countedQty: 49000, reason: 'SHRINKAGE' },
      ]).expect(200);
      await post(sheet.id).expect(201);

      const res = await as(request(server()).get('/stock/counts')).expect(200);

      expect(res.body).toHaveLength(1);
      expect(res.body[0].status).toBe('POSTED');
      expect(res.body[0].differences).toBe(1);
      expect(res.body[0].typedLines).toBe(1);
      expect(res.body[0].createdByUser).toBeTruthy();
    });

    it('у строки, которая сошлась, расхождения нет', async () => {
      await arrived(50000, 200);
      const sheet = await start();
      await save(sheet.id, [{ productId: riceId, countedQty: 50000 }]).expect(200);
      await post(sheet.id).expect(201);

      const res = await as(request(server()).get('/stock/counts')).expect(200);

      expect(res.body[0].typedLines).toBe(1);
      expect(res.body[0].differences).toBe(0);
    });

    it('черновик ещё ничего не разошёл — он просто в списке', async () => {
      const sheet = await start();

      const res = await as(request(server()).get('/stock/counts')).expect(200);

      expect(res.body[0].id).toBe(sheet.id);
      expect(res.body[0].status).toBe('DRAFT');
      expect(res.body[0].differences).toBe(0);
    });
  });
});

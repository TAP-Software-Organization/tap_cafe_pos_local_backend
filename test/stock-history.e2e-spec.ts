import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// What happened to an ingredient, and when.
///
/// The balance is a sum over the ledger; this is the ledger itself, read back.
/// A cafe reaches for it when the sum looks wrong — «there should be four kilos
/// and there is one» — so every row has to say what caused it, and the totals
/// have to be the whole period rather than whatever fitted on the page.
describe('what happened to an ingredient', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let token: string;
  let storeId: string;
  let barId: string;
  let riceId: string;
  let oilId: string;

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
    barId = (
      await fixture.prisma.storagePlace.create({
        data: { branchId: world.branchId, warehouseId: world.warehouseId, nameEn: 'Bar' },
      })
    ).id;
    riceId = (
      await fixture.prisma.stockProduct.create({
        data: { branchId: world.branchId, tenantId: world.tenantId, nameEn: 'Rice', nameRu: 'Рис', baseUnit: 'G' },
      })
    ).id;
    oilId = (
      await fixture.prisma.stockProduct.create({
        data: { branchId: world.branchId, tenantId: world.tenantId, nameEn: 'Oil', baseUnit: 'ML' },
      })
    ).id;
  });

  const server = () => fixture.app.getHttpServer();
  const as = (r: request.Test) => r.set('Authorization', `Bearer ${token}`);

  interface Move {
    productId?: string;
    qty: number;
    value?: number;
    reason?: string;
    wasteReason?: string | null;
    note?: string | null;
    at?: Date;
    placeId?: string;
    by?: string | null;
  }

  const move = (m: Move) =>
    fixture.prisma.stockMovement.create({
      data: {
        id: crypto.randomUUID(),
        branchId: world.branchId,
        storagePlaceId: m.placeId ?? storeId,
        productId: m.productId ?? riceId,
        qtyDelta: m.qty,
        valueDelta: m.value ?? 0,
        reason: (m.reason ?? (m.qty > 0 ? 'PURCHASE' : 'SALE')) as never,
        wasteReason: (m.wasteReason ?? null) as never,
        note: m.note ?? null,
        sourceKind: 'PURCHASE_LINE',
        sourceId: crypto.randomUUID(),
        occurredAt: m.at ?? new Date(),
        createdBy: m.by === undefined ? world.cashierCtx.userId : m.by,
      },
    });

  const history = (query = '') =>
    as(request(server()).get(`/stock/movements${query}`)).expect(200);

  const day = (n: number) => new Date(Date.UTC(2026, 0, n, 12));

  describe('the list itself', () => {
    it('is newest first, by when it happened', async () => {
      await move({ qty: 1000, at: day(3) });
      await move({ qty: -200, at: day(1) });
      await move({ qty: -300, at: day(5) });

      // One ingredient, so the branch's other stock cannot sit in the middle
      // of the three rows this is about.
      const res = await history(`?productId=${riceId}`);

      expect(res.body.total).toBe(3);
      expect(res.body.rows.map((r: any) => Number(r.qtyDelta))).toEqual([-300, 1000, -200]);
    });

    it('carries what caused the row, and who was signed in', async () => {
      await move({ qty: -500, reason: 'WASTE', wasteReason: 'SPOILED', note: 'fridge was off overnight' });

      const [row] = (await history()).body.rows;

      expect(row.reason).toBe('WASTE');
      expect(row.wasteReason).toBe('SPOILED');
      expect(row.note).toBe('fridge was off overnight');
      expect(row.sourceKind).toBeTruthy();
      expect(row.createdByUser.id).toBe(world.cashierCtx.userId);
      expect(row.product.nameRu).toBe('Рис');
      expect(row.storagePlace.nameEn).toBe('Store room');
    });

    it('keeps a row whose author has gone', async () => {
      await move({ qty: 1000, by: null });

      const [row] = (await history()).body.rows;

      expect(row.createdByUser).toBeNull();
    });
  });

  describe('narrowing it', () => {
    it('shows one ingredient and leaves the rest out', async () => {
      await move({ qty: 1000 });
      await move({ qty: 2000, productId: oilId });

      const res = await history(`?productId=${riceId}`);

      expect(res.body.total).toBe(1);
      expect(res.body.rows[0].product.id).toBe(riceId);
    });

    it('shows one reason', async () => {
      await move({ qty: 1000, reason: 'PURCHASE' });
      await move({ qty: -100, reason: 'WASTE', wasteReason: 'BROKEN' });

      const res = await history('?reason=WASTE');

      expect(res.body.total).toBe(1);
      expect(res.body.rows[0].reason).toBe('WASTE');
    });

    /// Экран списаний спрашивает «что испортилось», а не «что вообще
    /// списали»: на кухне это два разных разговора (Расул, 18 дек 2026).
    it('shows one kind of write-off', async () => {
      await move({ qty: -100, reason: 'WASTE', wasteReason: 'SPOILED' });
      await move({ qty: -200, reason: 'WASTE', wasteReason: 'BROKEN' });
      await move({ qty: 1000, reason: 'PURCHASE' });

      const res = await history('?wasteReason=SPOILED');

      expect(res.body.total).toBe(1);
      expect(res.body.rows[0].wasteReason).toBe('SPOILED');
      expect(Number(res.body.rows[0].qtyDelta)).toBe(-100);
    });

    it('counts the money of every write-off, not just one product', async () => {
      // Килограммы фарша с литрами масла не складываются, а манаты — да.
      await move({ qty: -100, value: -40, reason: 'WASTE', wasteReason: 'SPOILED' });
      await move({ qty: -2000, value: -60, reason: 'WASTE', wasteReason: 'SPOILED', productId: oilId });
      await move({ qty: 1000, value: 500, reason: 'PURCHASE' });

      const res = await history('?reason=WASTE');

      expect(Number(res.body.wasteValue)).toBe(100);
      expect(res.body.totals).toBeNull();
    });

    it('shows one storage place', async () => {
      await move({ qty: 1000 });
      await move({ qty: 500, placeId: barId });

      const res = await history(`?storagePlaceId=${barId}`);

      expect(res.body.total).toBe(1);
      expect(res.body.rows[0].storagePlace.id).toBe(barId);
    });

    it('cuts the period by when it happened', async () => {
      await move({ qty: 1000, at: day(1) });
      await move({ qty: -100, at: day(10) });
      await move({ qty: -200, at: day(20) });

      const res = await history(
        `?from=${day(5).toISOString()}&to=${day(15).toISOString()}`,
      );

      expect(res.body.total).toBe(1);
      expect(Number(res.body.rows[0].qtyDelta)).toBe(-100);
    });

    it('refuses a query it cannot read', async () => {
      await as(request(server()).get('/stock/movements?productId=not-a-uuid')).expect(400);
      await as(request(server()).get('/stock/movements?take=5000')).expect(400);
    });
  });

  describe('the totals', () => {
    it('cover the whole period and not the page', async () => {
      for (let i = 1; i <= 5; i++) await move({ qty: 1000, at: day(i) });
      for (let i = 6; i <= 9; i++) await move({ qty: -250, at: day(i) });

      const res = await history(`?productId=${riceId}&take=2`);

      // Two rows on the page, nine rows in the sums: a person who reads the
      // first screen of a long list still sees what the month did.
      expect(res.body.rows).toHaveLength(2);
      expect(res.body.total).toBe(9);
      expect(Number(res.body.totals.in)).toBe(5000);
      expect(Number(res.body.totals.out)).toBe(1000);
    });

    it('count what was thrown away, apart from what was sold', async () => {
      await move({ qty: 2000, value: 40 });
      await move({ qty: -300, reason: 'SALE', value: -6 });
      await move({ qty: -500, reason: 'WASTE', wasteReason: 'EXPIRED', value: -10 });

      const { totals } = (await history(`?productId=${riceId}`)).body;

      expect(Number(totals.in)).toBe(2000);
      expect(Number(totals.out)).toBe(800);
      expect(Number(totals.waste)).toBe(500);
      expect(Number(totals.wasteValue)).toBe(10);
    });

    it('obey the same filters the list does', async () => {
      await move({ qty: 1000, at: day(1) });
      await move({ qty: -400, at: day(10) });

      const { totals } = (
        await history(`?productId=${riceId}&from=${day(5).toISOString()}`)
      ).body;

      expect(Number(totals.in)).toBe(0);
      expect(Number(totals.out)).toBe(400);
    });

    it('are left out when the list is not one ingredient', async () => {
      // Grams of rice and millilitres of oil add up to a number in no unit at
      // all. Better no total than a meaningless one.
      await move({ qty: 1000 });
      await move({ qty: 2000, productId: oilId });

      const res = await history();

      expect(res.body.totals).toBeNull();
    });
  });

  describe('a person who holds one warehouse', () => {
    it('reads that warehouse and not the rest', async () => {
      const barWarehouse = await fixture.prisma.warehouse.create({
        data: { tenantId: world.tenantId, branchId: world.branchId, nameEn: 'Bar store' },
      });
      const barShelf = await fixture.prisma.storagePlace.create({
        data: { branchId: world.branchId, warehouseId: barWarehouse.id, nameEn: 'Bar shelf' },
      });
      await move({ qty: 1000 });
      await move({ qty: 500, placeId: barShelf.id });
      await fixture.prisma.warehouseAccess.create({
        data: {
          branchId: world.branchId,
          warehouseId: barWarehouse.id,
          userId: world.cashierCtx.userId,
        },
      });

      const res = await history();

      expect(res.body.total).toBe(1);
      expect(res.body.rows[0].storagePlace.id).toBe(barShelf.id);
    });
  });
});

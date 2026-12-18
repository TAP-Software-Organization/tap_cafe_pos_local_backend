import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// Goods arriving on a supplier's invoice (card #114).
///
/// This is where a product first gets a price. Until something priced comes
/// in, average cost is zero and every dish made of it reads as free — so the
/// invoice is not paperwork, it is the input to the whole cost side.
describe('receiving goods', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let token: string;
  let placeId: string;
  let riceId: string;
  let caseId: string;

  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    token = fixture.tokenFor(world.cashierCtx);

    placeId = (
      await fixture.prisma.storagePlace.create({
        data: { branchId: world.branchId, warehouseId: world.warehouseId, nameEn: 'Kitchen', isDefault: true },
      })
    ).id;
    const rice = await fixture.prisma.stockProduct.create({
      data: { branchId: world.branchId, tenantId: world.tenantId, nameEn: 'Rice', baseUnit: 'G' },
    });
    riceId = rice.id;
    // The cafe buys rice by the sack; it counts it in grams.
    caseId = (
      await fixture.prisma.stockProductUnit.create({
        data: {
          branchId: world.branchId,
          productId: riceId,
          code: 'sack',
          factorToBase: 25000,
          isPurchaseDefault: true,
        },
      })
    ).id;
  });

  const server = () => fixture.app.getHttpServer();
  const as = (r: request.Test) => r.set('Authorization', `Bearer ${token}`);

  const balance = async (productId: string) => {
    const agg = await fixture.prisma.stockMovement.aggregate({
      where: { productId },
      _sum: { qtyDelta: true, valueDelta: true },
    });
    return {
      qty: Number(agg._sum.qtyDelta ?? 0),
      value: Number(agg._sum.valueDelta ?? 0),
    };
  };

  it('offers what a line can name', async () => {
    const res = await as(request(server()).get('/stock/receiving-options')).expect(200);

    // The world's own product is on the shelf as well; this is about the one
    // this spec gave a purchase unit to.
    const rice = res.body.products.find((p: { id: string }) => p.id === riceId);
    expect(rice.units[0].code).toBe('sack');
    expect(Number(rice.units[0].factorToBase)).toBe(25000);
    expect(res.body.places[0].isDefault).toBe(true);
  });

  it('says what is held and what the last priced delivery cost a gram', async () => {
    const before = await as(request(server()).get('/stock/receiving-options')).expect(200);
    const fresh = before.body.products.find((p: { id: string }) => p.id === riceId);
    // Nothing came in yet: nothing held, and no price to remember.
    expect(Number(fresh.onHand)).toBe(0);
    expect(fresh.lastPrice).toBeNull();

    // 2 sacks at 120, then one free sack — a gift is not a price.
    await as(
      request(server())
        .post('/stock/receive')
        .send({ lines: [{ productId: riceId, quantity: 2, unitId: caseId, unitPrice: 120 }] }),
    ).expect(201);
    await as(
      request(server())
        .post('/stock/receive')
        .send({ lines: [{ productId: riceId, quantity: 1, unitId: caseId, unitPrice: 0 }] }),
    ).expect(201);

    const res = await as(request(server()).get('/stock/receiving-options')).expect(200);
    const rice = res.body.products.find((p: { id: string }) => p.id === riceId);
    expect(Number(rice.onHand)).toBe(75000);
    // 120 a sack of 25 000 g is 0.0048 a gram; the till turns it back into 120 a sack.
    expect(Number(rice.lastPrice.perBase)).toBeCloseTo(0.0048, 6);
    expect(typeof rice.lastPrice.at).toBe('string');
  });

  it('turns two sacks into grams on the shelf, and money on the row', async () => {
    await as(
      request(server())
        .post('/stock/receive')
        .send({
          number: 'A-17',
          lines: [{ productId: riceId, quantity: 2, unitId: caseId, unitPrice: 120 }],
        }),
    ).expect(201);

    // 2 sacks × 25 kg = 50 000 g, for 240.
    expect(await balance(riceId)).toEqual({ qty: 50000, value: 240 });
  });

  it('keeps both numbers and the factor between them', async () => {
    await as(
      request(server())
        .post('/stock/receive')
        .send({ lines: [{ productId: riceId, quantity: 2, unitId: caseId, unitPrice: 120 }] }),
    ).expect(201);

    const line = await fixture.prisma.supplyInvoiceLine.findFirstOrThrow();
    // What was typed, what it came to, and the factor used at that moment —
    // so a supplier changing the pack size cannot reprice this invoice later.
    expect(Number(line.enteredQty)).toBe(2);
    expect(Number(line.factorUsed)).toBe(25000);
    expect(Number(line.baseQty)).toBe(50000);
    expect(Number(line.lineTotal)).toBe(240);
  });

  it('takes a product with no purchase unit one to one', async () => {
    const salt = await fixture.prisma.stockProduct.create({
      data: { branchId: world.branchId, tenantId: world.tenantId, nameEn: 'Salt', baseUnit: 'G' },
    });

    await as(
      request(server())
        .post('/stock/receive')
        .send({ lines: [{ productId: salt.id, quantity: 500, unitPrice: 0.02 }] }),
    ).expect(201);

    expect((await balance(salt.id)).qty).toBe(500);
  });

  it('refuses a purchase unit that belongs to another product', async () => {
    const oil = await fixture.prisma.stockProduct.create({
      data: { branchId: world.branchId, tenantId: world.tenantId, nameEn: 'Oil', baseUnit: 'ML' },
    });

    const res = await as(
      request(server())
        .post('/stock/receive')
        .send({ lines: [{ productId: oil.id, quantity: 1, unitId: caseId, unitPrice: 10 }] }),
    ).expect(400);

    // A sack of rice priced as a litre of oil is how stock quietly doubles.
    expect(String(res.body.message)).toMatch(/purchase unit/i);
    expect((await balance(oil.id)).qty).toBe(0);
  });

  it('writes nothing at all when one line is bad', async () => {
    await as(
      request(server())
        .post('/stock/receive')
        .send({
          lines: [
            { productId: riceId, quantity: 1, unitId: caseId, unitPrice: 120 },
            { productId: '11111111-1111-4111-8111-111111111111', quantity: 1, unitPrice: 1 },
          ],
        }),
    ).expect(404);

    // Half an invoice is worse than none: the stock would be right and the
    // paperwork wrong, and nobody would know which.
    expect((await balance(riceId)).qty).toBe(0);
    expect(await fixture.prisma.supplyInvoice.count()).toBe(0);
  });

  it('gives a product its cost, which the dish then inherits', async () => {
    await as(
      request(server())
        .post('/stock/receive')
        .send({ lines: [{ productId: riceId, quantity: 2, unitId: caseId, unitPrice: 120 }] }),
    ).expect(201);

    // 240 over 50 000 g is 0.0048 a gram; a 300 g portion costs 1.44.
    const { qty, value } = await balance(riceId);
    expect((value / qty) * 300).toBeCloseTo(1.44, 2);
  });

  it('records when the goods came, not when they were typed in', async () => {
    const yesterday = new Date(Date.now() - 24 * 3600_000).toISOString();

    await as(
      request(server())
        .post('/stock/receive')
        .send({
          receivedAt: yesterday,
          lines: [{ productId: riceId, quantity: 1, unitId: caseId, unitPrice: 120 }],
        }),
    ).expect(201);

    const move = await fixture.prisma.stockMovement.findFirstOrThrow({
      where: { productId: riceId },
    });
    expect(move.occurredAt.toISOString()).toBe(yesterday);
  });

  describe('история приходов', () => {
    /// Накладная — бумага поставщика, превращённая в остаток и в цену: из неё
    /// считается себестоимость блюда. Поэтому её надо уметь перечитать
    /// (Расул, 16 дек 2026).
    it('перечисляет приходы, свежие сверху, с суммой и числом строк', async () => {
      await as(
        request(server())
          .post('/stock/receive')
          .send({
            number: 'A-17',
            lines: [{ productId: riceId, quantity: 2, unitId: caseId, unitPrice: 120 }],
          }),
      ).expect(201);
      await as(
        request(server())
          .post('/stock/receive')
          .send({ lines: [{ productId: riceId, quantity: 1, unitPrice: 0.02 }] }),
      ).expect(201);

      const res = await as(request(server()).get('/stock/invoices')).expect(200);

      expect(res.body).toHaveLength(2);
      const paper = res.body.find((i: { number: string }) => i.number === 'A-17');
      expect(Number(paper.total)).toBe(240);
      expect(paper.lines).toBe(1);
      expect(paper.createdByUser).toBeTruthy();
      expect(paper.storagePlace).toBeTruthy();
    });

    it('открывает одну накладную со строками — что, сколько и почём', async () => {
      const made = await as(
        request(server())
          .post('/stock/receive')
          .send({
            number: 'B-2',
            lines: [{ productId: riceId, quantity: 2, unitId: caseId, unitPrice: 120 }],
          }),
      ).expect(201);

      const res = await as(
        request(server()).get(`/stock/invoices/${made.body.id}`),
      ).expect(200);

      expect(res.body.number).toBe('B-2');
      expect(res.body.lines).toHaveLength(1);
      const line = res.body.lines[0];
      // Мешки, в которых принимали, а не граммы, в которых считают.
      expect(Number(line.enteredQty)).toBe(2);
      expect(Number(line.unitPrice)).toBe(120);
      expect(Number(line.lineTotal)).toBe(240);
      expect(Number(line.baseQty)).toBe(50000);
      expect(line.product.nameEn).toBeTruthy();
    });

    it('чужой накладной нет', async () => {
      await as(request(server()).get('/stock/invoices/' + crypto.randomUUID())).expect(404);
    });

    /// Пятьдесят последних накладных отвечают на «что привозили на неделе» и
    /// молчат на «что брали у этого поставщика в ноябре» (Расул, 18 дек 2026).
    describe('фильтры', () => {
      const receive = async (body: Record<string, unknown>) =>
        (await as(request(server()).post('/stock/receive').send(body)).expect(201)).body as {
          id: string;
        };

      const supplierNamed = async (name: string) =>
        (
          await as(request(server()).post('/stock/suppliers').send({ name })).expect(201)
        ).body as { id: string };

      const list = (query = '') =>
        as(request(server()).get(`/stock/invoices${query}`)).expect(200);

      it('только этот поставщик', async () => {
        const mine = await supplierNamed('Алиев');
        const other = await supplierNamed('Базар');
        await receive({
          number: 'S-1',
          supplierId: mine.id,
          lines: [{ productId: riceId, quantity: 1, unitPrice: 0.02 }],
        });
        await receive({
          number: 'S-2',
          supplierId: other.id,
          lines: [{ productId: riceId, quantity: 1, unitPrice: 0.02 }],
        });

        const res = await list(`?supplierId=${mine.id}`);

        expect(res.body.map((i: { number: string }) => i.number)).toEqual(['S-1']);
      });

      it('только этот период — по дате накладной, а не по дате записи', async () => {
        await receive({
          number: 'OLD',
          receivedAt: '2026-11-03T07:00:00.000Z',
          lines: [{ productId: riceId, quantity: 1, unitPrice: 0.02 }],
        });
        await receive({
          number: 'NEW',
          receivedAt: '2026-12-16T07:00:00.000Z',
          lines: [{ productId: riceId, quantity: 1, unitPrice: 0.02 }],
        });

        const res = await list('?from=2026-12-01T00:00:00.000Z');

        expect(res.body.map((i: { number: string }) => i.number)).toEqual(['NEW']);
      });

      it('страницами: сколько просили, столько и пришло', async () => {
        for (const number of ['P-1', 'P-2', 'P-3']) {
          await receive({ number, lines: [{ productId: riceId, quantity: 1, unitPrice: 0.02 }] });
        }

        const first = await list('?take=2');
        const second = await list('?take=2&skip=2');

        expect(first.body).toHaveLength(2);
        expect(second.body).toHaveLength(1);
      });
    });
  });
});

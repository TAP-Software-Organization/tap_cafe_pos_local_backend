import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';
import { StockLedgerService } from '../src/modules/stock/stock-ledger.service';

/// Selling a dish takes its ingredients off the shelf (card #112).
///
/// The deduction happens when the bill closes, in the same transaction, and
/// the rows it writes are immutable: an undo is a second, opposite row, never
/// an edit of the first (SYNC-CONTRACT R10).
describe('what a sale takes off the stock', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let token: string;
  let placeId: string;
  let riceId: string;
  let brothId: string;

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

    const rice = await fixture.prisma.stockProduct.create({
      data: {
        branchId: world.branchId,
        tenantId: world.tenantId,
        nameEn: 'Rice',
        baseUnit: 'G',
      },
    });
    riceId = rice.id;

    // A semi-finished good: a product that happens to have a recipe.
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

    // The world gives every dish a card, because a dish may not be created
    // without one. Here the card is the thing under test, so this spec takes
    // it off and writes its own — and in doing so keeps a card-less dish in
    // the suite, which is still what a cafe has from before the rule and what
    // an older box can still send.
    await fixture.prisma.stockRecipeLine.deleteMany({
      where: { ownerKind: 'DISH', ownerId: world.dishId },
    });
  });

  const server = () => fixture.app.getHttpServer();

  /** The dish uses `qty` of `productId`. */
  const recipe = (productId: string, qty: number, ownerId = world.dishId) =>
    fixture.prisma.stockRecipeLine.create({
      data: {
        branchId: world.branchId,
        ownerKind: 'DISH',
        ownerId,
        productId,
        grossQty: qty,
      },
    });

  /** Put `qty` of a product on the shelf, as a delivery would. */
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

  /** Sell `quantity` of the world's dish and pay for it in full. */
  const sellAndPay = async (quantity = 1) => {
    const created = await request(server())
      .post('/orders')
      .set('Authorization', `Bearer ${token}`)
      .send({
        orderType: 'TAKEAWAY',
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity }],
      })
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

  const movements = (orderId?: string) =>
    fixture.prisma.stockMovement.findMany({
      // The world arrives with a delivery of its own, so its dishes do not
      // read as sold out. This spec counts what its own shelf did.
      where: { branchId: world.branchId, productId: { not: world.productId } },
      orderBy: { createdAt: 'asc' },
    });

  const balance = async (productId: string) => {
    const agg = await fixture.prisma.stockMovement.aggregate({
      where: { productId },
      _sum: { qtyDelta: true },
    });
    return Number(agg._sum.qtyDelta ?? 0);
  };

  it('takes the recipe off the shelf when the bill is paid', async () => {
    await recipe(riceId, 300);

    await sellAndPay(2);

    const rows = await movements();
    expect(rows).toHaveLength(1);
    expect(rows[0].productId).toBe(riceId);
    expect(Number(rows[0].qtyDelta)).toBe(-600); // 300 g twice
    expect(rows[0].reason).toBe('SALE');
    expect(rows[0].storagePlaceId).toBe(placeId);
    expect(await balance(riceId)).toBe(-600);
  });

  it('deducts a semi-finished good as itself, not as what it was made of', async () => {
    // Soup uses broth; broth is made of rice. Selling soup must take broth —
    // the rice left when the cook recorded the production.
    await recipe(brothId, 300);
    await fixture.prisma.stockRecipeLine.create({
      data: {
        branchId: world.branchId,
        ownerKind: 'PRODUCT',
        ownerId: brothId,
        productId: riceId,
        grossQty: 2000,
      },
    });
    // Бульон сварен и записан: пока он на полке, уходит он сам. Чего не
    // хватает, берётся рисом — это проверяет prep-floor.e2e-spec.
    await receive(brothId, 5000);

    await sellAndPay(1);

    const rows = await movements();
    expect(rows.filter((r) => r.reason === 'SALE').map((r) => r.productId)).toEqual([brothId]);
    expect(await balance(riceId)).toBe(0);
  });

  it('выход не вписан, заготовка уже в минусе — уходит состав, минус не растёт', async () => {
    // Lounge Bar, 19 дек 2026: у 36 заготовок из 39 выход пустой, белый соус
    // ушёл в −24 кг. Карта соуса: 800 г риса и 200 г воды — это килограмм.
    const water = await fixture.prisma.stockProduct.create({
      data: { branchId: world.branchId, tenantId: world.tenantId, nameEn: 'Water', baseUnit: 'ML' },
    });
    await fixture.prisma.stockProduct.update({ where: { id: brothId }, data: { plannedYield: null } });
    await recipe(brothId, 100);
    for (const [productId, grossQty] of [
      [riceId, 800],
      [water.id, 200],
    ] as const) {
      await fixture.prisma.stockRecipeLine.create({
        data: { branchId: world.branchId, ownerKind: 'PRODUCT', ownerId: brothId, productId, grossQty },
      });
    }
    await receive(brothId, -24390);

    await sellAndPay(2);

    expect(await balance(brothId)).toBe(-24390);
    expect(await balance(riceId)).toBe(-160); // 200 г соуса — пятая часть карты
    expect(await balance(water.id)).toBe(-40);
  });

  it('writes nothing for a dish that has no recipe', async () => {
    await sellAndPay(1);

    expect(await movements()).toHaveLength(0);
  });

  it('lets stock go negative rather than refuse the sale', async () => {
    // The till is offline by design and cannot know the whole truth; refusing
    // a guest over stock it cannot verify is the worse failure.
    await recipe(riceId, 300);

    await sellAndPay(1);

    expect(await balance(riceId)).toBe(-300);
  });

  it('puts the stock back for food the kitchen never saw', async () => {
    // A bill closed by mistake: paid, voided — which puts the order back in
    // service — and then cancelled. Nothing was ever cooked, so the stock is
    // still on the shelf and the ledger must say so.
    await recipe(riceId, 300);
    const orderId = await sellAndPay(1);
    const payment = await fixture.prisma.orderPayment.findFirstOrThrow({ where: { orderId } });
    await request(server())
      .post(`/payments/${payment.id}/void`)
      .set('Authorization', `Bearer ${token}`)
      .expect(201);

    await request(server())
      .post(`/orders/${orderId}/cancel`)
      .set('Authorization', `Bearer ${token}`)
      .send({ reason: 'GUEST_LEFT' })
      .expect(201);

    const rows = await movements();
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.reason)).toEqual(['SALE', 'SALE_RETURN']);
    // The first row is untouched: an undo is a new row, never an edit.
    expect(Number(rows[0].qtyDelta)).toBe(-300);
    expect(Number(rows[1].qtyDelta)).toBe(300);
    expect(await balance(riceId)).toBe(0);
  });

  it('does not put back food the kitchen had already made', async () => {
    // Un-paid is not un-cooked. Ingredients that went through the pass are
    // gone whatever happens to the bill; calling that a return would make the
    // next stocktake pay for the lie. It is a write-off, with a reason.
    await recipe(riceId, 300);
    const orderId = await sellAndPay(1);
    await fixture.prisma.orderItem.updateMany({
      where: { orderId },
      data: { printedAt: new Date() },
    });
    const payment = await fixture.prisma.orderPayment.findFirstOrThrow({ where: { orderId } });
    await request(server())
      .post(`/payments/${payment.id}/void`)
      .set('Authorization', `Bearer ${token}`)
      .expect(201);

    await request(server())
      .post(`/orders/${orderId}/cancel`)
      .set('Authorization', `Bearer ${token}`)
      .send({ reason: 'GUEST_LEFT' })
      .expect(201);

    expect(await movements()).toHaveLength(1);
    expect(await balance(riceId)).toBe(-300);
  });

  it('does not double the deduction when the close runs twice', async () => {
    await recipe(riceId, 300);
    const orderId = await sellAndPay(1);

    // The same event, turned into movements a second time: a retried close, a
    // replayed batch. The id is derived from the event, so this is the same
    // row and the balance does not move.
    const order = await fixture.prisma.order.findUniqueOrThrow({ where: { id: orderId } });
    await fixture.app.get(StockLedgerService).deductForOrder(fixture.prisma, order.id);

    expect(await movements()).toHaveLength(1);
    expect(await balance(riceId)).toBe(-300);
  });

  it('leaves a cancelled line out of the sale', async () => {
    await recipe(riceId, 300);

    const created = await request(server())
      .post('/orders')
      .set('Authorization', `Bearer ${token}`)
      .send({
        orderType: 'TAKEAWAY',
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
      })
      .expect(201);
    const orderId = created.body.id as string;
    const itemId = created.body.items[0].id as string;
    await fixture.prisma.orderItem.update({
      where: { id: itemId },
      data: { cancelledAt: new Date(), chargeGuest: false },
    });

    const order = await fixture.prisma.order.findUniqueOrThrow({ where: { id: orderId } });
    const total = Number(order.total);
    await request(server())
      .post(`/orders/${orderId}/payments`)
      .set('Authorization', `Bearer ${token}`)
      .send({ type: 'CASH', amount: total, givenAmount: total })
      .expect(201);

    // Cooked and refused is not a sale; if the food was made, it is a
    // write-off with a reason, which the waste screen records (card #114).
    expect(await movements()).toHaveLength(0);
  });
});

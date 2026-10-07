import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// A promotion aimed at a category, against the order a cafe actually takes:
/// one dish from the promoted category and one from outside it. Reported from
/// the floor as "the discount is not on the bill" — and the engine that
/// decides it has no tests of its own, so this walks the whole path instead:
/// create the order, ask for the bill, read what the guest would be handed.
describe('a promotion on a whole category', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let token: string;
  let plainDishId: string;

  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    token = fixture.tokenFor(world.cashierCtx);

    // A dish outside the promoted category. The fixture's two dishes both sit
    // in "Drinks", and an order made only of promoted dishes is exactly the
    // case that already worked.
    const food = await fixture.prisma.category.create({
      data: {
        branchId: world.branchId,
        nameEn: 'Food',
        nameRu: 'Еда',
        nameTm: 'Nahar',
      },
    });
    const plain = await fixture.prisma.dish.create({
      data: {
        branchId: world.branchId,
        nameEn: 'Burger',
        nameRu: 'Бургер',
        nameTm: 'Burger',
        price: 50,
        kitchenStationId: world.stationId,
      },
    });
    await fixture.prisma.dishCategory.create({
      data: { dishId: plain.id, categoryId: food.id },
    });
    plainDishId = plain.id;
  });

  /// 20% off everything in the fixture's "Drinks" category.
  const categoryPromotion = () =>
    fixture.prisma.promotion.create({
      data: {
        branchId: world.branchId,
        nameEn: 'Drinks -20%',
        nameRu: 'Напитки -20%',
        type: 'PERCENT_OFF',
        scope: 'ITEMS',
        percent: 20,
        isActive: true,
        targets: {
          create: [{ role: 'APPLIES', categoryId: world.categoryId, quantity: 1 }],
        },
      },
    });

  const openOrder = async (items: { dishId: string; quantity: number }[]) => {
    const res = await request(fixture.app.getHttpServer())
      .post('/orders')
      .set('Authorization', `Bearer ${token}`)
      .send({
        orderType: 'DINE_IN',
        tableId: world.assignedTableId,
        items: items.map((i) => ({ itemType: 'DISH', ...i })),
      })
      .expect(201);
    return res.body.id as string;
  };

  const reload = (id: string) =>
    fixture.prisma.order.findUniqueOrThrow({ where: { id } });

  const ledger = (id: string) =>
    fixture.prisma.orderPromotion.findMany({ where: { orderId: id } });

  it('takes 20% off a drink ordered on its own', async () => {
    await categoryPromotion();

    const orderId = await openOrder([{ dishId: world.dishId, quantity: 1 }]);

    const order = await reload(orderId);
    expect(Number(order.discountTotal)).toBe(2);
    expect(Number(order.total)).toBe(8);
    expect((await ledger(orderId)).map((p) => p.nameSnapshot)).toEqual([
      'Drinks -20%',
    ]);
  });

  it('still takes it off when the order also holds something uncovered', async () => {
    // The reported case. 20% of the 10 drink, nothing off the 50 burger:
    // 60 - 2 = 58. The failure being guarded against is a discount of 0.
    await categoryPromotion();

    const orderId = await openOrder([
      { dishId: world.dishId, quantity: 1 },
      { dishId: plainDishId, quantity: 1 },
    ]);

    const order = await reload(orderId);
    expect(Number(order.subtotal)).toBe(60);
    expect(Number(order.discountTotal)).toBe(2);
    expect(Number(order.total)).toBe(58);
  });

  it('carries the promotion onto the bill the guest is handed', async () => {
    await categoryPromotion();
    const orderId = await openOrder([
      { dishId: world.dishId, quantity: 1 },
      { dishId: plainDishId, quantity: 1 },
    ]);

    const bill = await request(fixture.app.getHttpServer())
      .post(`/orders/${orderId}/bill`)
      .set('Authorization', `Bearer ${token}`)
      .expect(201);

    expect(Number(bill.body.discountTotal)).toBe(2);
    // The endpoint answers with the order, not with the receipt payload —
    // the ledger rides along under its own name, and this is what the till
    // reads to put a name on the discount line.
    expect(bill.body.orderPromotions).toHaveLength(1);
    const [applied] = bill.body.orderPromotions;
    expect(applied.nameSnapshot).toBe('Drinks -20%');
    // A decimal arrives as whatever text Prisma gives it — "2", not "2.00" —
    // so anything reading it has to parse rather than print it as it stands.
    expect(Number(applied.discountAmount)).toBe(2);
  });

  it('takes nothing off an order that holds none of the category', async () => {
    await categoryPromotion();

    const orderId = await openOrder([{ dishId: plainDishId, quantity: 1 }]);

    const order = await reload(orderId);
    expect(Number(order.discountTotal)).toBe(0);
    expect(await ledger(orderId)).toEqual([]);
  });

  it('follows the order when a covered dish is added later', async () => {
    // The cashier opens with the burger and the guest then asks for a latte.
    await categoryPromotion();
    const orderId = await openOrder([{ dishId: plainDishId, quantity: 1 }]);
    expect(Number((await reload(orderId)).discountTotal)).toBe(0);

    await request(fixture.app.getHttpServer())
      .post(`/orders/${orderId}/items`)
      .set('Authorization', `Bearer ${token}`)
      .send({ itemType: 'DISH', dishId: world.dishId, quantity: 1 })
      .expect(201);

    expect(Number((await reload(orderId)).discountTotal)).toBe(2);
  });

  /// Splitting the bill. The discount belongs to the dishes it came off, and
  /// a guest paying for one of them takes it with him.
  describe('billing part of the order', () => {
    const billFor = (orderId: string, lines: { itemId: string; quantity: number }[]) =>
      request(fixture.app.getHttpServer())
        .post(`/orders/${orderId}/bill`)
        .set('Authorization', `Bearer ${token}`)
        .send({ lines });

    const itemsOf = (orderId: string) =>
      fixture.prisma.orderItem.findMany({
        where: { orderId },
        orderBy: { createdAt: 'asc' },
      });

    it('gives the whole discount to the dish that earned it', async () => {
      await categoryPromotion();
      const orderId = await openOrder([
        { dishId: world.dishId, quantity: 1 },
        { dishId: plainDishId, quantity: 1 },
      ]);
      const [drink] = await itemsOf(orderId);

      const bill = await billFor(orderId, [
        { itemId: drink.id, quantity: 1 },
      ]).expect(201);

      // 20% of the 10 drink. Prorating by share of the money would make this
      // 10/60 of 2 = 0.33, and the guest would be short-changed.
      expect(Number(bill.body.billAmount)).toBe(8);
    });

    it('gives none of it to the dish that did not', async () => {
      await categoryPromotion();
      const orderId = await openOrder([
        { dishId: world.dishId, quantity: 1 },
        { dishId: plainDishId, quantity: 1 },
      ]);
      const [, burger] = await itemsOf(orderId);

      const bill = await billFor(orderId, [
        { itemId: burger.id, quantity: 1 },
      ]).expect(201);

      // The burger is 50 and no promotion touches it.
      expect(Number(bill.body.billAmount)).toBe(50);
    });

    it('the two halves still add up to the whole', async () => {
      await categoryPromotion();
      const orderId = await openOrder([
        { dishId: world.dishId, quantity: 1 },
        { dishId: plainDishId, quantity: 1 },
      ]);
      const [drink, burger] = await itemsOf(orderId);

      const first = await billFor(orderId, [{ itemId: drink.id, quantity: 1 }]);
      const second = await billFor(orderId, [{ itemId: burger.id, quantity: 1 }]);

      expect(Number(first.body.billAmount) + Number(second.body.billAmount)).toBe(58);
    });
  });
});

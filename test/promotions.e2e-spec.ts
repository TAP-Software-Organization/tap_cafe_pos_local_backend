import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld, makeDish } from './seed-fixture';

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
    const plain = await makeDish(fixture.prisma, world, {
      branchId: world.branchId,
      nameEn: 'Burger',
      nameRu: 'Бургер',
      nameTm: 'Burger',
      price: 50,
      kitchenStationId: world.stationId,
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

  /// The bill prints the name the promotion had when it applied. It used to
  /// keep one name of the three, always English, so a Russian receipt said
  /// "Drinks -20%" to a guest reading Russian.
  describe('the name the bill will print', () => {
    it('keeps every language the promotion had', async () => {
      await fixture.prisma.promotion.update({
        where: { id: (await categoryPromotion()).id },
        data: { nameTm: 'Içgiler -20%' },
      });

      const orderId = await openOrder([{ dishId: world.dishId, quantity: 1 }]);

      const [row] = await ledger(orderId);
      expect(row.nameSnapshot).toBe('Drinks -20%');
      expect(row.nameRuSnapshot).toBe('Напитки -20%');
      expect(row.nameTmSnapshot).toBe('Içgiler -20%');
    });

    it('leaves a language the promotion never had empty', async () => {
      // The fixture's promotion has no Turkmen name. Null, not '', because
      // null is what the bill reads as "print the English one".
      await categoryPromotion();

      const orderId = await openOrder([{ dishId: world.dishId, quantity: 1 }]);

      const [row] = await ledger(orderId);
      expect(row.nameRuSnapshot).toBe('Напитки -20%');
      expect(row.nameTmSnapshot).toBeNull();
    });

    it('holds the name it had, not the one it has now', async () => {
      // The whole reason for a snapshot: renaming a promotion must not
      // rewrite a bill that has already been figured.
      const promo = await categoryPromotion();
      const orderId = await openOrder([{ dishId: world.dishId, quantity: 1 }]);

      await fixture.prisma.promotion.update({
        where: { id: promo.id },
        data: { nameRu: 'Напитки -30%' },
      });

      const [row] = await ledger(orderId);
      expect(row.nameRuSnapshot).toBe('Напитки -20%');
    });

    it('hands all three to whoever asked for the bill', async () => {
      // The console picks its own language, so it needs them on the wire.
      await categoryPromotion();
      const orderId = await openOrder([{ dishId: world.dishId, quantity: 1 }]);

      const bill = await request(fixture.app.getHttpServer())
        .post(`/orders/${orderId}/bill`)
        .set('Authorization', `Bearer ${token}`)
        .expect(201);

      expect(bill.body.orderPromotions[0]).toMatchObject({
        nameSnapshot: 'Drinks -20%',
        nameRuSnapshot: 'Напитки -20%',
        nameTmSnapshot: null,
      });
    });
  });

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

  /// Pricing the basket before it is sent. The till used to add its own lines
  /// up, so a promotion was invisible until the order came back: the card
  /// said 8 for a drink and the basket said 10.
  describe('quoting a basket', () => {
    const quote = (items: { dishId: string; quantity: number }[], extra = {}) =>
      request(fixture.app.getHttpServer())
        .post('/orders/quote')
        .set('Authorization', `Bearer ${token}`)
        .send({
          orderType: 'DINE_IN',
          items: items.map((i) => ({ itemType: 'DISH', ...i })),
          ...extra,
        });

    it('names the promotion and what it takes off', async () => {
      await categoryPromotion();

      const res = await quote([
        { dishId: world.dishId, quantity: 1 },
        { dishId: plainDishId, quantity: 1 },
      ]).expect(201);

      expect(res.body.subtotal).toBe('60.00');
      expect(res.body.discountTotal).toBe('2.00');
      expect(res.body.total).toBe('58.00');
      expect(res.body.promotions).toEqual([
        expect.objectContaining({
          nameSnapshot: 'Drinks -20%',
          discountAmount: '2.00',
        }),
      ]);
    });

    it('says the same thing the order then charges', async () => {
      // The whole point of the endpoint. If these two ever disagree, the
      // cashier reads one figure out loud and the guest is charged another.
      await categoryPromotion();
      const basket = [
        { dishId: world.dishId, quantity: 2 },
        { dishId: plainDishId, quantity: 1 },
      ];

      const quoted = await quote(basket).expect(201);
      const orderId = await openOrder(basket);
      const order = await reload(orderId);

      expect(quoted.body.subtotal).toBe(Number(order.subtotal).toFixed(2));
      expect(quoted.body.discountTotal).toBe(Number(order.discountTotal).toFixed(2));
      expect(quoted.body.total).toBe(Number(order.total).toFixed(2));
    });

    it('takes nothing off a basket the promotion does not cover', async () => {
      await categoryPromotion();

      const res = await quote([{ dishId: plainDishId, quantity: 1 }]).expect(201);

      expect(res.body.discountTotal).toBe('0.00');
      expect(res.body.promotions).toEqual([]);
      expect(res.body.total).toBe('50.00');
    });

    it('adds a delivery fee on top, undiscounted', async () => {
      await categoryPromotion();
      // The branch's price, which is what the order will be charged too.
      await fixture.prisma.branch.update({
        where: { id: world.branchId },
        data: { deliveryFee: 15 },
      });

      const res = await quote([{ dishId: world.dishId, quantity: 1 }], {
        orderType: 'DELIVERY',
      }).expect(201);

      // 10 of food, 2 off it, 15 for the courier which no promotion touches.
      expect(res.body.discountTotal).toBe('2.00');
      expect(res.body.deliveryFee).toBe('15.00');
      expect(res.body.total).toBe('23.00');
    });

    it('creates nothing', async () => {
      await categoryPromotion();
      const before = await fixture.prisma.order.count();

      await quote([{ dishId: world.dishId, quantity: 1 }]).expect(201);

      expect(await fixture.prisma.order.count()).toBe(before);
      expect(await fixture.prisma.orderItem.count()).toBe(0);
    });

    it('refuses a dish that is not on sale here', async () => {
      const other = await fixture.prisma.branch.create({
        data: { tenantId: world.tenantId, name: 'Other', address: 'y' },
      });
      // A dish is required to have a station — one with nowhere to be made
      // is one the kitchen never sees.
      const theirStation = await fixture.prisma.kitchenStation.create({
        data: { branchId: other.id, name: 'Their pass' },
      });
      // The other cafe's own shelf: a card points at a product of the branch
      // whose dish it describes, and every dish needs one.
      const theirProduct = await fixture.prisma.stockProduct.create({
        data: { branchId: other.id, tenantId: world.tenantId, nameEn: 'Theirs', baseUnit: 'G' },
      });
      const theirs = await makeDish(
        fixture.prisma,
        { branchId: other.id, productId: theirProduct.id },
        {
          branchId: other.id,
          nameEn: 'Theirs',
          nameRu: 'Чужое',
          nameTm: 'Olaryňky',
          price: 5,
          kitchenStationId: theirStation.id,
        },
      );

      await quote([{ dishId: theirs.id, quantity: 1 }]).expect(400);
    });
  });

  /// What the basket is close to. The commonest promotion a cafe writes —
  /// "25 off from 200" — is invisible to the guest it was written for unless
  /// the basket says how far off it is.
  describe('promotions within reach', () => {
    const quote = (items: { dishId: string; quantity: number }[]) =>
      request(fixture.app.getHttpServer())
        .post('/orders/quote')
        .set('Authorization', `Bearer ${token}`)
        .send({
          orderType: 'DINE_IN',
          items: items.map((i) => ({ itemType: 'DISH', ...i })),
        });

    it('says how much more an order discount needs', async () => {
      await fixture.prisma.promotion.create({
        data: {
          branchId: world.branchId,
          nameEn: '-25 from 200',
          type: 'FIXED_OFF',
          scope: 'ORDER',
          amount: 25,
          minOrderAmount: 200,
          isActive: true,
        },
      });

      // Two burgers at 50 and a drink at 10: 110, which is 90 short.
      const res = await quote([
        { dishId: plainDishId, quantity: 2 },
        { dishId: world.dishId, quantity: 1 },
      ]).expect(201);

      expect(res.body.discountTotal).toBe('0.00');
      expect(res.body.nearly).toEqual([
        expect.objectContaining({
          nameSnapshot: '-25 from 200',
          shortfallAmount: '90.00',
          minOrderAmount: '200.00',
        }),
      ]);
    });

    it('says nothing once the basket has earned it', async () => {
      await fixture.prisma.promotion.create({
        data: {
          branchId: world.branchId,
          nameEn: '-25 from 200',
          type: 'FIXED_OFF',
          scope: 'ORDER',
          amount: 25,
          minOrderAmount: 200,
          isActive: true,
        },
      });

      const res = await quote([{ dishId: plainDishId, quantity: 5 }]).expect(201);

      expect(res.body.discountTotal).toBe('25.00');
      expect(res.body.nearly).toEqual([]);
    });

    it('says how many more a buy-two-get-one needs', async () => {
      await fixture.prisma.promotion.create({
        data: {
          branchId: world.branchId,
          nameEn: 'Latte 2 + 1',
          type: 'BUY_X_GET_Y',
          isActive: true,
          targets: {
            create: [
              { role: 'BUY', dishId: world.dishId, quantity: 2 },
              { role: 'GET', dishId: world.dishId, quantity: 1, discountPercent: 100 },
            ],
          },
        },
      });

      const two = await quote([{ dishId: world.dishId, quantity: 2 }]).expect(201);

      // Two are bought and paid for; the third is the free one.
      expect(two.body.discountTotal).toBe('0.00');
      expect(two.body.nearly).toEqual([
        expect.objectContaining({ shortfallUnits: 1, rewardUnits: 1 }),
      ]);

      const three = await quote([{ dishId: world.dishId, quantity: 3 }]).expect(201);

      expect(three.body.discountTotal).toBe('10.00');
      expect(three.body.total).toBe('20.00');
    });
  });

  /// The guest tablet has no login and adds its own basket up in front of
  /// the guest. It cannot work out a buy-two-get-one at all, so the figure
  /// on its screen was simply wrong whenever one applied.
  describe('a guest tablet quoting its basket', () => {
    const quote = (body: Record<string, unknown>) =>
      request(fixture.app.getHttpServer()).post('/public/orders/quote').send(body);

    it('prices the basket without a login', async () => {
      await categoryPromotion();

      const res = await quote({
        tableId: world.assignedTableId,
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
      }).expect(201);

      expect(res.body.subtotal).toBe('10.00');
      expect(res.body.discountTotal).toBe('2.00');
      expect(res.body.total).toBe('8.00');
    });

    it('works out the buy-two-get-one the tablet cannot', async () => {
      await fixture.prisma.promotion.create({
        data: {
          branchId: world.branchId,
          nameEn: 'Latte 2 + 1',
          type: 'BUY_X_GET_Y',
          isActive: true,
          targets: {
            create: [
              { role: 'BUY', dishId: world.dishId, quantity: 2 },
              { role: 'GET', dishId: world.dishId, quantity: 1, discountPercent: 100 },
            ],
          },
        },
      });

      const res = await quote({
        tableId: world.assignedTableId,
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 3 }],
      }).expect(201);

      expect(res.body.discountTotal).toBe('10.00');
      expect(res.body.total).toBe('20.00');
    });

    it('creates nothing, and says so by the count', async () => {
      const before = await fixture.prisma.order.count();

      await quote({
        tableId: world.assignedTableId,
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
      }).expect(201);

      expect(await fixture.prisma.order.count()).toBe(before);
    });

    it('refuses a table that does not exist', async () => {
      await quote({
        tableId: '00000000-0000-4000-8000-0000000000ff',
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
      }).expect(404);
    });
  });
});

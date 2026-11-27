import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// Delivery was in the OrderType enum and the service already skipped the
/// table check for it, but the create DTO rejected the value and the model had
/// nowhere to put an address or a fee.
describe('delivery orders', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let token: string;

  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    token = fixture.tokenFor(world.cashierCtx);
  });

  const server = () => fixture.app.getHttpServer();

  const create = (body: Record<string, unknown>) =>
    request(server())
      .post('/orders')
      .set('Authorization', `Bearer ${token}`)
      .send({
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
        ...body,
      });

  it('accepts a delivery order with an address', async () => {
    const res = await create({
      orderType: 'DELIVERY',
      deliveryAddress: 'Ashgabat, Garaşsyzlyk şaýoly 15, kw. 42',
    }).expect(201);

    expect(res.body.orderType).toBe('DELIVERY');
    expect(res.body.tableId).toBeNull();
  });

  it('refuses a delivery order with no address', async () => {
    await create({ orderType: 'DELIVERY' }).expect(400);
  });

  it('refuses a delivery order whose address is only whitespace', async () => {
    await create({ orderType: 'DELIVERY', deliveryAddress: '   ' }).expect(400);
  });

  it('stores the address trimmed', async () => {
    const res = await create({
      orderType: 'DELIVERY',
      deliveryAddress: '  Bitarap Türkmenistan şaýoly 7  ',
    }).expect(201);

    const order = await fixture.prisma.order.findUniqueOrThrow({
      where: { id: res.body.id },
    });
    expect(order.deliveryAddress).toBe('Bitarap Türkmenistan şaýoly 7');
  });

  /// What delivery costs is the branch's price, not a figure in the request.
  /// It used to come from the body, so the same trip cost whatever the person
  /// taking the call happened to type.
  const setDelivery = (data: {
    deliveryFee?: number;
    freeDeliveryFrom?: number | null;
  }) =>
    fixture.prisma.branch.update({ where: { id: world.branchId }, data });

  it('adds the branch’s delivery fee to the total', async () => {
    const withoutFee = await create({
      orderType: 'DELIVERY',
      deliveryAddress: 'A street',
    }).expect(201);

    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    token = fixture.tokenFor(world.cashierCtx);
    await setDelivery({ deliveryFee: 12.5 });

    const withFee = await create({
      orderType: 'DELIVERY',
      deliveryAddress: 'A street',
    }).expect(201);

    expect(Number(withFee.body.total) - Number(withoutFee.body.total)).toBeCloseTo(
      12.5,
      2,
    );
  });

  it('stops charging for the trip once the basket earns free delivery', async () => {
    await setDelivery({ deliveryFee: 12.5, freeDeliveryFrom: 5 });

    const res = await create({
      orderType: 'DELIVERY',
      deliveryAddress: 'A street',
    }).expect(201);

    const order = await fixture.prisma.order.findUniqueOrThrow({
      where: { id: res.body.id },
    });
    expect(Number(order.subtotal)).toBeGreaterThanOrEqual(5);
    expect(Number(order.deliveryFee)).toBe(0);
  });

  it('still charges when the basket is short of the free line', async () => {
    await setDelivery({ deliveryFee: 12.5, freeDeliveryFrom: 10_000 });

    const res = await create({
      orderType: 'DELIVERY',
      deliveryAddress: 'A street',
    }).expect(201);

    const order = await fixture.prisma.order.findUniqueOrThrow({
      where: { id: res.body.id },
    });
    expect(Number(order.deliveryFee)).toBe(12.5);
  });

  it('charges every order when there is no free line at all', async () => {
    // Null is not zero: a line of zero would make every delivery free.
    await setDelivery({ deliveryFee: 12.5, freeDeliveryFrom: null });

    const res = await create({
      orderType: 'DELIVERY',
      deliveryAddress: 'A street',
    }).expect(201);

    const order = await fixture.prisma.order.findUniqueOrThrow({
      where: { id: res.body.id },
    });
    expect(Number(order.deliveryFee)).toBe(12.5);
  });

  it('does not let a promotion discount the courier', async () => {
    // The fee is added after the discount cap, so a whole-order promotion can
    // never eat into it.
    await setDelivery({ deliveryFee: 15 });
    const res = await create({
      orderType: 'DELIVERY',
      deliveryAddress: 'A street',
    }).expect(201);

    const order = await fixture.prisma.order.findUniqueOrThrow({
      where: { id: res.body.id },
    });
    const expected =
      Number(order.subtotal) -
      Number(order.discountTotal) +
      Number(order.taxTotal) +
      Number(order.deliveryFee);
    expect(Number(order.total)).toBeCloseTo(expected, 2);
  });

  it('keeps the fee off a dine-in order however the branch prices delivery', async () => {
    await setDelivery({ deliveryFee: 99 });
    const res = await create({
      orderType: 'DINE_IN',
      tableId: world.assignedTableId,
      deliveryAddress: 'Nowhere',
    }).expect(201);

    const order = await fixture.prisma.order.findUniqueOrThrow({
      where: { id: res.body.id },
    });
    expect(order.deliveryAddress).toBeNull();
    expect(Number(order.deliveryFee)).toBe(0);
  });

  it('a takeaway order still needs no table and no address', async () => {
    const res = await create({ orderType: 'TAKEAWAY' }).expect(201);
    expect(res.body.orderType).toBe('TAKEAWAY');
    expect(res.body.tableId).toBeNull();
  });

  it('rejects an unknown order type', async () => {
    await create({ orderType: 'TELEPORT' }).expect(400);
  });

  it('takes the price the cashier set for this one trip', async () => {
    // Цену назначает филиал — пока кассир не сказал другого про эту
    // поездку. Сказанное живёт в своей колонке и переживает пересчёт;
    // подробности в delivery-price-by-hand.e2e-spec.ts.
    const res = await create({
      orderType: 'DELIVERY',
      deliveryAddress: 'A street',
      deliveryFee: 5,
    }).expect(201);

    expect(Number(res.body.deliveryFee)).toBe(5);
  });

  it('rejects a negative price in the branch’s own settings', async () => {
    await request(server())
      .patch('/settings')
      .set('Authorization', `Bearer ${token}`)
      .send({ deliveryFee: -5 })
      .expect(400);
  });

  describe('finding one', () => {
    /// An order with no table cannot be reached by the console's table grid,
    /// which is how every other order is opened. Filtering by type is the way
    /// in, and there was no such filter.
    beforeEach(async () => {
      await create({
        orderType: 'DELIVERY',
        deliveryAddress: 'Ashgabat, Garassyzlyk 145',
      }).expect(201);
      await create({ orderType: 'TAKEAWAY' }).expect(201);
      await create({ orderType: 'DINE_IN', tableId: world.assignedTableId }).expect(201);
    });

    const list = (query: string) =>
      request(server())
        .get(`/orders?limit=50${query}`)
        .set('Authorization', `Bearer ${token}`);

    it('returns only the type asked for', async () => {
      const res = await list('&orderType=DELIVERY').expect(200);

      expect(res.body.items).toHaveLength(1);
      expect(res.body.items[0].orderType).toBe('DELIVERY');
      expect(res.body.items[0].deliveryAddress).toContain('Garassyzlyk');
    });

    it('tells takeaway apart from delivery', async () => {
      const res = await list('&orderType=TAKEAWAY').expect(200);

      expect(res.body.items).toHaveLength(1);
      expect(res.body.items[0].tableId).toBeNull();
    });

    it('still returns everything when no type is asked for', async () => {
      const res = await list('').expect(200);
      expect(res.body.items.length).toBeGreaterThanOrEqual(3);
    });

    it('narrows by status alongside the type', async () => {
      const res = await list('&orderType=DELIVERY&status=OPEN').expect(200);
      expect(res.body.items.every((o: { orderType: string }) => o.orderType === 'DELIVERY'))
        .toBe(true);
    });

    it('refuses a type that is not one of the three', async () => {
      await list('&orderType=WALK_IN').expect(400);
    });
  });
});

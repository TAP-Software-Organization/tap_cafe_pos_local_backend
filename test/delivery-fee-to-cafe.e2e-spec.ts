import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// Кому идёт плата за доставку (Rasul, 12 Dec 2026): настройка филиала
/// `deliveryFeeToCafe`.
///  - false (по умолчанию, как было) — курьеры оставляют доставку себе: курьер
///    сдаёт заказ без доставки, в выручке её нет, а если доставка всё же
///    прошла через кассу, ящик смены её не ждёт («Доставка — курьерам»).
///  - true — ресторан платит курьерам сам: курьер сдаёт всё, доставка — выручка.
/// Касса и кабинет считают одинаково: ящик снимает ту же долю, что tillPayments.
describe('delivery fee: the couriers\' or the restaurant\'s', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let token: string;

  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    const permission = await fixture.prisma.permission.create({
      data: { name: 'reports.view', groupName: 'reports' },
    });
    await fixture.prisma.rolePermission.create({
      data: { roleId: world.cashierCtx.roleId, permissionId: permission.id },
    });
    token = fixture.tokenFor(world.cashierCtx);
    await fixture.prisma.branch.update({
      where: { id: world.branchId },
      data: { deliveryFee: 10, timezone: 'Asia/Ashgabat' },
    });
  });

  const server = () => fixture.app.getHttpServer();
  const auth = (req: request.Test) => req.set('Authorization', `Bearer ${token}`);
  const settings = () => auth(request(server()).get('/settings')).expect(200);
  const setFeeToCafe = (v: boolean) =>
    auth(request(server()).patch('/settings')).send({ deliveryFeeToCafe: v }).expect(200);
  const pay = (orderId: string, type: string, amount: number) =>
    auth(request(server()).post(`/orders/${orderId}/payments`)).send({ type, amount }).expect(201);
  const drawer = async () => (await auth(request(server()).get('/shifts/current')).expect(200)).body.drawer;
  const today = () =>
    new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Ashgabat' }).format(new Date());

  /// A delivery the kitchen has: 10 dishes plus a delivery fee of 10.
  async function delivery(): Promise<{ id: string; total: number; fee: number }> {
    const res = await auth(request(server()).post('/orders'))
      .send({
        orderType: 'DELIVERY',
        deliveryAddress: 'Ashgabat, Oguzhan 12',
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 10 }],
      })
      .expect(201);
    const id = res.body.id as string;
    await auth(request(server()).post(`/orders/${id}/send-to-kitchen`)).expect(201);
    const order = await fixture.prisma.order.findUniqueOrThrow({ where: { id } });
    expect(Number(order.deliveryFee)).toBe(10);
    return { id, total: Number(order.total), fee: Number(order.deliveryFee) };
  }

  const closeDelivered = (id: string) =>
    auth(request(server()).post(`/orders/${id}/delivered`)).send({}).expect(201);

  it('the setting: false by default, written and read back, left alone by a till that does not send it', async () => {
    expect((await settings()).body.deliveryFeeToCafe).toBe(false);
    await setFeeToCafe(true);
    expect((await settings()).body.deliveryFeeToCafe).toBe(true);
    // An old till saves its settings without the field: the setting stays.
    await auth(request(server()).patch('/settings')).send({ deliveryFee: 12 }).expect(200);
    expect((await settings()).body.deliveryFeeToCafe).toBe(true);
    await setFeeToCafe(false);
    expect((await settings()).body.deliveryFeeToCafe).toBe(false);
    await auth(request(server()).patch('/settings')).send({ deliveryFeeToCafe: 'yes' }).expect(400);
  });

  describe('couriers keep the fee (default)', () => {
    it('the courier owes the bill without the fee', async () => {
      const { id, total, fee } = await delivery();
      const { body } = await auth(request(server()).get(`/orders/${id}`)).expect(200);
      expect(Number(body.courierDue)).toBeCloseTo(total - fee, 2);
      expect(Number(body.courierDueLeft)).toBeCloseTo(total - fee, 2);
    });

    it('a fee that came through the till is not expected in the drawer, and is not revenue', async () => {
      const before = await drawer();
      // One courier hands over the whole total, fee included; another the
      // food only, as usual.
      const a = await delivery();
      await pay(a.id, 'CASH', a.total);
      const b = await delivery();
      await pay(b.id, 'CASH', b.total - b.fee);

      const d = await drawer();
      expect(d.deliveryFeesCash).toBe('10.00');
      expect(d.deliveryFeesCard).toBe('0.00');
      expect(Number(d.cashPayments) - Number(before.cashPayments)).toBeCloseTo(a.total - a.fee + b.total - b.fee, 2);
      // The old lines still add up to the expected cash.
      expect(Number(d.expectedCash)).toBeCloseTo(Number(d.openingCash) + Number(d.cashPayments), 2);

      // The cabinet's figures on the box: the same money.
      const { body: sales } = await auth(request(server()).get(`/reports/sales?from=${today()}&to=${today()}`)).expect(200);
      expect(sales.summary.paid).toBeCloseTo(a.total - a.fee + b.total - b.fee, 2);
      expect(sales.summary.revenue).toBeCloseTo(a.total - a.fee + b.total - b.fee, 2);
      expect(sales.summary.deliveryFees).toBeCloseTo(20, 2);

      const { body: cash } = await auth(request(server()).get(`/reports/shift-cash?shiftIds=${world.shiftId}`)).expect(200);
      expect(cash.shifts[0].payments.cash).toBe(d.cashPayments);
      expect(cash.shifts[0]).toMatchObject({ deliveryFeesCash: '10.00', deliveryFeesCard: '0.00', deliveryFeesOther: '0.00' });
      expect(cash.totals.deliveryFeesCash).toBe('10.00');
      expect(cash.shifts[0].expected.cash).toBe(d.expectedCash);

      const { body: delivered } = await auth(request(server()).get(`/reports/delivery?from=${today()}&to=${today()}`)).expect(200);
      expect(delivered.deliveryFeeToCafe).toBe(false);
      expect(delivered.summary.fees).toBeCloseTo(20, 2);
    });

    it('the summary\'s turnover is without the fee', async () => {
      const a = await delivery();
      await pay(a.id, 'CASH', a.total - a.fee);
      await closeDelivered(a.id);
      const { body } = await auth(request(server()).get('/reports/summary?period=today')).expect(200);
      expect(Number(body.money.turnover)).toBeCloseTo(a.total - a.fee, 2);
      expect(body.delivery.deliveryFeeToCafe).toBe(false);
    });
  });

  describe('the restaurant takes the fee', () => {
    beforeEach(() => setFeeToCafe(true));

    it('the courier owes the whole total, and the order is paid only when it is in', async () => {
      const { id, total, fee } = await delivery();
      const { body } = await auth(request(server()).get(`/orders/${id}`)).expect(200);
      expect(Number(body.courierDue)).toBeCloseTo(total, 2);

      await pay(id, 'CASH', total - fee);
      const part = await auth(request(server()).get(`/orders/${id}`)).expect(200);
      expect(Number(part.body.courierDueLeft)).toBeCloseTo(fee, 2);
      expect(part.body.paidAt).toBeNull();

      await pay(id, 'CASH', fee);
      const paid = await auth(request(server()).get(`/orders/${id}`)).expect(200);
      expect(Number(paid.body.courierDueLeft)).toBe(0);
      expect(paid.body.paidAt).not.toBeNull();
    });

    it('the whole payment is in the drawer and in the revenue', async () => {
      const before = await drawer();
      const a = await delivery();
      await pay(a.id, 'CASH', a.total);

      const d = await drawer();
      expect(d.deliveryFeesCash).toBe('0.00');
      expect(Number(d.cashPayments) - Number(before.cashPayments)).toBeCloseTo(a.total, 2);

      const { body: sales } = await auth(request(server()).get(`/reports/sales?from=${today()}&to=${today()}`)).expect(200);
      expect(sales.summary.paid).toBeCloseTo(a.total, 2);
      expect(sales.summary.revenue).toBeCloseTo(a.total, 2);
      expect(Object.fromEntries(sales.channels.map((c: any) => [c.type, c.revenue]))).toEqual({ DELIVERY: a.total });

      const { body: dash } = await auth(request(server()).get('/reports/dashboard?range=today')).expect(200);
      expect(dash.kpis.revenue.value).toBeCloseTo(a.total, 2);
      expect(dash.channels.find((c: any) => c.type === 'DELIVERY').revenue).toBeCloseTo(a.total, 2);

      const { body: delivered } = await auth(request(server()).get(`/reports/delivery?from=${today()}&to=${today()}`)).expect(200);
      expect(delivered.deliveryFeeToCafe).toBe(true);

      const { body: cash } = await auth(request(server()).get(`/reports/shift-cash?shiftIds=${world.shiftId}`)).expect(200);
      expect(cash.shifts[0]).toMatchObject({ deliveryFeesCash: '0.00', deliveryFeesCard: '0.00', deliveryFeesOther: '0.00' });
      expect(cash.shifts[0].payments.cash).toBe(d.cashPayments);
    });

    it('the summary\'s turnover is with the fee', async () => {
      const a = await delivery();
      await pay(a.id, 'CASH', a.total);
      await closeDelivered(a.id);
      const { body } = await auth(request(server()).get('/reports/summary?period=today')).expect(200);
      expect(Number(body.money.turnover)).toBeCloseTo(a.total, 2);
      expect(body.delivery.deliveryFeeToCafe).toBe(true);
    });
  });
});

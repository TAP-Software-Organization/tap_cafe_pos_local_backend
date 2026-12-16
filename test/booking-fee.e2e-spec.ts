import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// What holding a table costs, charged once per booking and sitting beside
/// the service charge: on top of the food, outside the discount, outside the
/// service percentage.
describe('the table booking fee', () => {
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

  const setFee = (bookingFee: number) =>
    request(server())
      .patch('/settings')
      .set('Authorization', `Bearer ${token}`)
      .send({ bookingFee })
      .expect(200);

  /// A booking covering right now on the table an order will be opened at.
  const bookNow = (
    status: 'PENDING' | 'CONFIRMED' | 'SEATED' | 'CANCELLED' = 'SEATED',
    tableId?: string,
  ) =>
    fixture.prisma.reservation.create({
      data: {
        branchId: world.branchId,
        tableId: tableId ?? world.assignedTableId,
        customerNameSnapshot: 'Ата',
        customerPhoneSnapshot: '+99365000000',
        guestsCount: 4,
        reservedFor: new Date(),
        durationMinutes: 90,
        status,
      },
    });

  const openOrder = async (tableId?: string) => {
    const res = await request(server())
      .post('/orders')
      .set('Authorization', `Bearer ${token}`)
      .send({
        orderType: 'DINE_IN',
        tableId: tableId ?? world.assignedTableId,
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
        // The table is held for this very guest, and seating them is the
        // point; without this the till refuses, which is a different test.
        overrideBookingHold: true,
      })
      .expect(201);
    return res.body.id as string;
  };

  const reload = (id: string) =>
    fixture.prisma.order.findUniqueOrThrow({ where: { id } });

  it('charges the branch price for a booked table', async () => {
    await setFee(20);
    const booking = await bookNow();

    const orderId = await openOrder();

    const order = await reload(orderId);
    expect(Number(order.bookingFee)).toBe(20);
    expect(order.reservationId).toBe(booking.id);
    // 10 of food plus 20 for the table.
    expect(Number(order.total)).toBe(30);
  });

  it('charges nothing at a table nobody booked', async () => {
    await setFee(20);

    const orderId = await openOrder();

    const order = await reload(orderId);
    expect(Number(order.bookingFee)).toBe(0);
    expect(order.reservationId).toBeNull();
    expect(Number(order.total)).toBe(10);
  });

  it('charges nothing while the branch price is zero', async () => {
    await bookNow();

    const orderId = await openOrder();

    expect(Number((await reload(orderId)).bookingFee)).toBe(0);
  });

  it('ignores a booking that was cancelled', async () => {
    await setFee(20);
    await bookNow('CANCELLED');

    const orderId = await openOrder();

    expect(Number((await reload(orderId)).bookingFee)).toBe(0);
  });

  it('charges one booking once, however many orders it takes', async () => {
    // The party settles up and the table takes a second order under the same
    // booking. The table was held once and is paid for once.
    await setFee(20);
    await bookNow();
    const first = await openOrder();
    expect(Number((await reload(first)).bookingFee)).toBe(20);

    // Free the table without cancelling: the first order is alive and has
    // already paid for the booking.
    await request(server())
      .patch(`/orders/${first}/table`)
      .set('Authorization', `Bearer ${token}`)
      .send({ tableId: world.otherTableId })
      .expect(200);

    const second = await openOrder();
    expect(Number((await reload(second)).bookingFee)).toBe(0);
  });

  it('charges again when the order that paid was cancelled', async () => {
    // A cancelled order charged nobody anything, so the booking is still
    // unpaid for.
    await setFee(20);
    await bookNow();
    const first = await openOrder();

    await request(server())
      .post(`/orders/${first}/cancel`)
      .set('Authorization', `Bearer ${token}`)
      .send({ reason: 'Гость передумал' })
      .expect(201);

    const second = await openOrder();
    expect(Number((await reload(second)).bookingFee)).toBe(20);
  });

  it('is outside the discount and outside the service charge', async () => {
    await setFee(20);
    // Обслуживание теперь автоуслуга из справочника, а не число филиала.
    // Правило от этого не меняется: бронь вне скидки и вне обслуживания.
    await fixture.prisma.serviceCharge.create({
      data: {
        branchId: world.branchId,
        name: 'Service',
        nameRu: 'Обслуживание',
        direction: 'CHARGE',
        chargeType: 'PERCENT',
        amount: '10',
        isAuto: true,
      },
    });
    await fixture.prisma.promotion.create({
      data: {
        branchId: world.branchId,
        nameEn: 'Drinks -20%',
        type: 'PERCENT_OFF',
        scope: 'ITEMS',
        percent: 20,
        isActive: true,
        targets: { create: [{ role: 'APPLIES', categoryId: world.categoryId }] },
      },
    });
    await bookNow();

    const order = await reload(await openOrder());

    // Food 10, 2 off it, service 10% of the remaining 8 = 0.80, and the 20
    // for the table on top of all of it.
    // Строки услуг лежат своей таблицей — reload читает сам заказ.
    const services = await fixture.prisma.orderServiceCharge.findMany({
      where: { orderId: order.id },
    });
    expect(Number(order.discountTotal)).toBe(2);
    expect(services).toHaveLength(1);
    expect(Number(services[0].total)).toBe(0.8);
    expect(Number(order.bookingFee)).toBe(20);
    expect(Number(order.total)).toBe(28.8);
  });

  it('is quoted before the order is sent, or the basket would lie', async () => {
    await setFee(20);
    await bookNow();

    const quoted = await request(server())
      .post('/orders/quote')
      .set('Authorization', `Bearer ${token}`)
      .send({
        orderType: 'DINE_IN',
        tableId: world.assignedTableId,
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
      })
      .expect(201);

    expect(quoted.body.bookingFee).toBe('20.00');
    expect(quoted.body.total).toBe('30.00');

    const order = await reload(await openOrder());
    expect(quoted.body.total).toBe(Number(order.total).toFixed(2));
  });

  it('can be taken off by the cashier', async () => {
    // The booking was the cafe's own, or the manager waived it. Someone has
    // to be able to say so without cancelling the order.
    await setFee(20);
    await bookNow();
    const orderId = await openOrder();

    await request(server())
      .patch(`/orders/${orderId}/booking-fee`)
      .set('Authorization', `Bearer ${token}`)
      .send({ bookingFee: 0 })
      .expect(200);

    const order = await reload(orderId);
    expect(Number(order.bookingFee)).toBe(0);
    expect(Number(order.total)).toBe(10);
  });

  it('goes on the bill that settles the order, once', async () => {
    await setFee(20);
    await bookNow();
    const orderId = await openOrder();

    const bill = await request(server())
      .post(`/orders/${orderId}/bill`)
      .set('Authorization', `Bearer ${token}`)
      .expect(201);

    expect(Number(bill.body.billAmount)).toBe(30);
  });

  /// Плата за бронь услугой (Расул, 17 дек 2026: «плату за бронь тоже
  /// переведем в услуги»). Главное правило: услугой или старой колонкой, но
  /// никогда обоими сразу — иначе гость платит за один стол дважды.
  describe('как услуга справочника', () => {
    const bookingService = (amount: number, staffSharePercent = 0) =>
      request(server())
        .post('/settings/service-charges')
        .set('Authorization', `Bearer ${token}`)
        .send({
          name: 'Бронь стола',
          chargeType: 'FIXED',
          amount,
          isAuto: true,
          onBooking: true,
          staffSharePercent,
        })
        .expect(201);

    const charges = (orderId: string) =>
      fixture.prisma.orderServiceCharge.findMany({ where: { orderId } });

    it('берёт цену услуги, а старую колонку не трогает', async () => {
      await setFee(20);
      await bookingService(35);
      const booking = await bookNow();

      const orderId = await openOrder();

      const order = await reload(orderId);
      // Колонка молчит: за бронь взяла услуга.
      expect(Number(order.bookingFee)).toBe(0);
      expect(order.reservationId).toBe(booking.id);
      const rows = await charges(orderId);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ nameSnapshot: 'Бронь стола', direction: 'CHARGE' });
      expect(Number(rows[0].total)).toBe(35);
      // Еда на десять плюс тридцать пять за стол.
      expect(Number(order.total)).toBe(45);
    });

    it('за столом без брони услуга не встаёт', async () => {
      await bookingService(35);

      const orderId = await openOrder();

      expect(await charges(orderId)).toHaveLength(0);
      expect(Number((await reload(orderId)).total)).toBe(10);
    });

    /// Второй заход той же компании под той же бронью — не вторая бронь.
    /// Заказ за тем же столом, пока первый открыт, — это дозаказ в него же,
    /// поэтому первый сначала рассчитывают.
    it('на одну бронь берётся один раз', async () => {
      await bookingService(35);
      await bookNow();

      const first = await openOrder();
      expect(await charges(first)).toHaveLength(1);

      await fixture.prisma.order.update({
        where: { id: first },
        data: { orderStatus: 'CLOSED', closedAt: new Date() },
      });

      const second = await openOrder();
      expect(second).not.toBe(first);
      expect(await charges(second)).toHaveLength(0);
      expect(Number((await reload(second)).total)).toBe(10);
      expect((await reload(second)).reservationId).toBeNull();
    });

    it('доля персонала ложится в строку снимком', async () => {
      await bookingService(35, 40);
      await bookNow();

      const rows = await charges(await openOrder());
      expect(Number(rows[0].staffSharePercent)).toBe(40);

      // Поменяли долю назавтра — вчерашняя строка та же.
      const service = await fixture.prisma.serviceCharge.findFirstOrThrow({
        where: { onBooking: true },
      });
      await request(server())
        .patch(`/settings/service-charges/${service.id}`)
        .set('Authorization', `Bearer ${token}`)
        .send({ staffSharePercent: 10 })
        .expect(200);
      const again = await fixture.prisma.orderServiceCharge.findFirstOrThrow({
        where: { id: rows[0].id },
      });
      expect(Number(again.staffSharePercent)).toBe(40);
    });
  });
});

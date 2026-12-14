import dayjs from 'dayjs';
import timezonePlugin from 'dayjs/plugin/timezone';
import utcPlugin from 'dayjs/plugin/utc';
import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// The summary an owner opens the console for: what came in, when the room
/// was full, what sold, and how long the kitchen took.
dayjs.extend(utcPlugin);
dayjs.extend(timezonePlugin);

describe('the summary report', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let token: string;

  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    token = fixture.tokenFor(world.cashierCtx);
    // The report is an owner's screen; the seeded cashier holds every
    // permission the fixture grants, reports included.
    await grantReports();
  });

  /// The fixture's roles are built from a fixed list that predates this
  /// screen, so the permission is added here rather than widening every
  /// other spec's world.
  async function grantReports() {
    const permission = await fixture.prisma.permission.create({
      data: { name: 'reports.view', groupName: 'reports' },
    });
    await fixture.prisma.rolePermission.create({
      data: { roleId: world.cashierCtx.roleId, permissionId: permission.id },
    });
  }

  const server = () => fixture.app.getHttpServer();

  /// Часовой пояс, в котором сегодняшний день уже достаточно стар.
  ///
  /// «Сегодня» у отчёта начинается с полуночи по часам кафе, а тест ниже
  /// ставит счета за 150 и 90 минут до текущей минуты. Между полуночью и 02:30
  /// ранний счёт оказывается вчерашним, и тест падал у того, кто работает
  /// ночью, и в CI (пояс кафе ашхабадский — значит с 19:00 до 21:30 UTC).
  /// Проверяется разбивка по часам, а она от пояса не зависит, поэтому кафе на
  /// время теста живёт там, где день начался давно. Такой пояс в списке есть
  /// всегда: чтобы не подошёл ни один, в Ашхабаде и в UTC одновременно должно
  /// быть меньше трёх часов ночи, а они расходятся на пять.
  const zoneWithAnOldEnoughDay = () =>
    ['Asia/Ashgabat', 'UTC', 'America/New_York', 'Pacific/Auckland', 'Asia/Tokyo'].find(
      (zone) => dayjs().tz(zone).hour() >= 3,
    ) ?? 'UTC';

  /// The clock these numbers are counted by: the cafe's, which is a column on
  /// the branch and not the clock of whatever machine runs the tests. Asking
  /// the date object directly — `d.getHours()` — passes on a laptop standing
  /// in the same zone and fails on a CI runner in UTC, which is how the report
  /// came to be bucketing by the database's timezone unnoticed.
  const cafeClock = async () => {
    const branch = await fixture.prisma.branch.findUniqueOrThrow({
      where: { id: world.branchId },
      select: { timezone: true },
    });
    const zone = branch.timezone || 'Asia/Ashgabat';
    return {
      zone,
      hourOf: (at: Date) => dayjs(at).tz(zone).hour(),
      /// Monday is 1 and Sunday is 7 — the order a week is read in.
      isoDowOf: (at: Date) => {
        const day = dayjs(at).tz(zone).day();
        return day === 0 ? 7 : day;
      },
    };
  };

  const summary = async (period?: string) => {
    const res = await request(server())
      .get('/reports/summary')
      .query(period ? { period } : {})
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    return res.body as {
      period: string;
      money: {
        turnover: string;
        orders: number;
        averageCheck: string | null;
        writeOff: string;
        cancelledOrders: number;
      };
      byHour: { hour: number; orders: number; turnover: string }[];
      byWeekday: { weekday: number; orders: number; turnover: string }[];
      topDishes: { nameSnapshot: string; quantity: number; turnover: string }[];
      kitchen: {
        cooked: number;
        averageMinutes: number | null;
        refusalsByReason: { reason: string; count: number }[];
      };
    };
  };

  /// A bill that was actually settled, closed at a given moment.
  async function closedOrder({
    closedAt,
    total,
    dishes = 1,
  }: {
    closedAt: Date;
    total: number;
    dishes?: number;
  }) {
    const order = await fixture.prisma.order.create({
      data: {
        tenantId: world.tenantId,
        branchId: world.branchId,
        shiftId: world.shiftId,
        tableId: world.assignedTableId,
        orderNumber: Math.floor(Math.random() * 100000),
        orderType: 'DINE_IN',
        orderStatus: 'CLOSED',
        subtotal: total,
        total,
        taxTotal: 0,
        closedAt,
        createdAt: closedAt,
        createdBy: world.cashierCtx.userId,
      },
    });
    await fixture.prisma.orderItem.create({
      data: {
        orderId: order.id,
        itemType: 'DISH',
        dishId: world.dishId,
        nameSnapshot: 'Latte',
        nameRuSnapshot: 'Латте',
        priceSnapshot: total,
        unitPrice: total,
        totalPrice: total,
        quantity: dishes,
        lockedAt: closedAt,
      },
    });
    return order;
  }

  it('counts what was taken, and what a bill came to on average', async () => {
    await closedOrder({ closedAt: new Date(), total: 100 });
    await closedOrder({ closedAt: new Date(), total: 50 });

    const report = await summary();

    expect(report.money.orders).toBe(2);
    expect(report.money.turnover).toBe('150.00');
    expect(report.money.averageCheck).toBe('75.00');
  });

  it('says there is no average when nothing was sold', async () => {
    const report = await summary();

    // Not "0.00": zero would read as food given away, and nothing was.
    expect(report.money.orders).toBe(0);
    expect(report.money.averageCheck).toBeNull();
  });

  it('leaves a live order out of the money — it is not takings yet', async () => {
    await request(server())
      .post('/orders')
      .set('Authorization', `Bearer ${token}`)
      .send({
        orderType: 'DINE_IN',
        tableId: world.assignedTableId,
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
      })
      .expect(201);

    expect((await summary()).money.orders).toBe(0);
  });

  it('keeps a week to the week and a day to the day', async () => {
    const threeDaysAgo = new Date(Date.now() - 3 * 24 * 3600_000);
    await closedOrder({ closedAt: threeDaysAgo, total: 40 });
    await closedOrder({ closedAt: new Date(), total: 60 });

    expect((await summary('today')).money.turnover).toBe('60.00');
    expect((await summary('week')).money.turnover).toBe('100.00');
    expect((await summary('month')).money.turnover).toBe('100.00');
  });

  it('says which hours the room was full', async () => {
    // Two hours the day has already had — a bill cannot be closed in an hour
    // that has not happened, and the window ends at now.
    await fixture.prisma.branch.update({
      where: { id: world.branchId },
      data: { timezone: zoneWithAnOldEnoughDay() },
    });
    const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000);
    const quiet = minutesAgo(150);
    const busy = minutesAgo(90);
    await closedOrder({ closedAt: quiet, total: 10 });
    await closedOrder({ closedAt: busy, total: 20 });
    await closedOrder({ closedAt: busy, total: 30 });

    const hours = (await summary()).byHour;
    const cafe = await cafeClock();

    expect(hours.find((h) => h.hour === cafe.hourOf(quiet))?.orders).toBe(1);
    const busiest = hours.find((h) => h.hour === cafe.hourOf(busy));
    expect(busiest?.orders).toBe(2);
    expect(busiest?.turnover).toBe('50.00');
    // Hours nothing happened in are absent rather than zero-filled; the
    // screen draws the day, and empty is a shape it can draw.
    expect(hours).toHaveLength(2);
  });

  it('says which days of the week carry the room', async () => {
    // Two different weekdays inside the month: one busy, one quiet.
    const daysAgo = (d: number) => new Date(Date.now() - d * 24 * 3600_000);
    const busy = daysAgo(2);
    const quiet = daysAgo(5);
    await closedOrder({ closedAt: busy, total: 20 });
    await closedOrder({ closedAt: busy, total: 30 });
    await closedOrder({ closedAt: quiet, total: 10 });

    const days = (await summary('month')).byWeekday;
    const cafe = await cafeClock();

    const busiest = days.find((d) => d.weekday === cafe.isoDowOf(busy));
    expect(busiest?.orders).toBe(2);
    expect(busiest?.turnover).toBe('50.00');
    expect(days.find((d) => d.weekday === cafe.isoDowOf(quiet))?.orders).toBe(1);
    // A weekday nothing happened on is absent, the same way an empty hour is.
    expect(days).toHaveLength(2);
  });

  it('ranks what sold, in every language it was sold under', async () => {
    await closedOrder({ closedAt: new Date(), total: 30, dishes: 3 });
    await closedOrder({ closedAt: new Date(), total: 10, dishes: 1 });

    const top = (await summary()).topDishes;

    expect(top[0].nameSnapshot).toBe('Latte');
    expect(top[0].quantity).toBe(4);
    expect(top[0].turnover).toBe('40.00');
    expect((top[0] as { nameRuSnapshot?: string }).nameRuSnapshot).toBe('Латте');
  });

  it('reports no cooking time from a kitchen that only prints', async () => {
    await closedOrder({ closedAt: new Date(), total: 10 });

    const kitchen = (await summary()).kitchen;

    // A printer hears nothing back, so there is nothing to average — which is
    // not the same as "it took no time".
    expect(kitchen.cooked).toBe(0);
    expect(kitchen.averageMinutes).toBeNull();
  });

  it('averages how long the kitchen took, once a screen has answered', async () => {
    const order = await closedOrder({ closedAt: new Date(), total: 10 });
    const sentAt = new Date(Date.now() - 20 * 60_000);
    await fixture.prisma.order.update({
      where: { id: order.id },
      data: { sentAt },
    });
    await fixture.prisma.orderItem.updateMany({
      where: { orderId: order.id },
      data: {
        kitchenStartedAt: new Date(sentAt.getTime() + 60_000),
        kitchenReadyAt: new Date(sentAt.getTime() + 12 * 60_000),
      },
    });

    const kitchen = (await summary()).kitchen;

    expect(kitchen.cooked).toBe(1);
    expect(kitchen.averageMinutes).toBe(12);
  });

  it('counts what the kitchen refused, and why', async () => {
    const order = await closedOrder({ closedAt: new Date(), total: 10 });
    await fixture.prisma.orderItem.updateMany({
      where: { orderId: order.id },
      data: {
        cancelRequestedAt: new Date(),
        cancelReason: 'OUT_OF_STOCK',
      },
    });

    const refusals = (await summary()).kitchen.refusalsByReason;

    expect(refusals).toEqual([{ reason: 'OUT_OF_STOCK', count: 1 }]);
  });

  it('keeps the summary away from someone with no right to reports', async () => {
    const cookToken = fixture.tokenFor(world.kitchenCtx);

    await request(server())
      .get('/reports/summary')
      .set('Authorization', `Bearer ${cookToken}`)
      .expect(403);
  });

  describe('delivery and staff (as the cabinet counts them)', () => {
    async function deliveryOrder(opts: {
      fee: number;
      status?: 'OPEN' | 'CLOSED' | 'CANCELLED';
      total?: number;
    }) {
      const now = new Date();
      return fixture.prisma.order.create({
        data: {
          tenantId: world.tenantId,
          branchId: world.branchId,
          shiftId: world.shiftId,
          orderNumber: Math.floor(Math.random() * 100000),
          orderType: 'DELIVERY',
          orderStatus: opts.status ?? 'CLOSED',
          deliveryAddress: 'Mir 3',
          deliveryFee: opts.fee,
          subtotal: opts.total ?? 100,
          total: (opts.total ?? 100) + opts.fee,
          taxTotal: 0,
          closedAt: opts.status === 'CLOSED' || !opts.status ? now : null,
          createdAt: now,
          createdBy: world.cashierCtx.userId,
          servedBy: world.waiterId,
        },
      });
    }

    async function courier(username: string, phone: string) {
      const user = await fixture.prisma.user.create({
        data: { tenantId: world.tenantId, phone, username },
      });
      return fixture.prisma.courier.create({
        data: { userId: user.id, branchId: world.branchId, vehicleType: 'BIKE' },
      });
    }

    it('adds up delivery fees, courier pay and the cash a courier still holds', async () => {
      const merdan = await courier('Merdan', '+99365000101');
      const a = await deliveryOrder({ fee: 20 });
      const b = await deliveryOrder({ fee: 10, status: 'OPEN' });
      await deliveryOrder({ fee: 0 });
      await deliveryOrder({ fee: 15, status: 'CANCELLED' });
      await fixture.prisma.delivery.create({
        data: {
          orderId: a.id,
          courierId: merdan.id,
          status: 'DELIVERED',
          courierFee: 12,
          cashCollected: 120,
          cashHandedOverAt: new Date(),
        },
      });
      await fixture.prisma.delivery.create({
        data: {
          orderId: b.id,
          courierId: merdan.id,
          status: 'PICKED_UP',
          courierFee: 6,
          cashCollected: 110,
        },
      });

      const { delivery } = (await summary()) as unknown as {
        delivery: Record<string, unknown> & {
          byCourier: Record<string, unknown>[];
        };
      };

      expect(delivery).toMatchObject({
        orders: 3,
        fees: '30.00',
        avgFee: '10.00',
        freeOrders: 1,
        closedOrders: 2,
        closedFees: '20.00',
        openOrders: 1,
        openFees: '10.00',
        courierFees: '18.00',
        cafeKeeps: '12.00',
        cashCollected: '230.00',
        cashHandedOver: '120.00',
        cashOnHand: '110.00',
        cancelledOrders: 1,
        cancelledFees: '15.00',
      });
      const byName = Object.fromEntries(
        delivery.byCourier.map((c) => [c.name ?? '—', c]),
      );
      expect(byName.Merdan).toMatchObject({
        orders: 2,
        delivered: 1,
        fees: '30.00',
        courierFees: '18.00',
        cashOnHand: '110.00',
      });
      // The free order never went to a courier: it shows with no courier.
      expect(byName['—']).toMatchObject({ courierId: null, orders: 1, fees: '0.00' });
    });

    it('credits an order to the waiter who served it, a payment to who rang it up', async () => {
      const order = await deliveryOrder({ fee: 0, total: 80 });
      await deliveryOrder({ fee: 0, total: 40 });
      await deliveryOrder({ fee: 0, total: 999, status: 'CANCELLED' });
      await fixture.prisma.orderPayment.create({
        data: {
          orderId: order.id,
          branchId: world.branchId,
          shiftId: world.shiftId,
          type: 'CASH',
          amount: 80,
          createdBy: world.cashierCtx.userId,
          capturedAt: new Date(),
        },
      });

      const { staff } = (await summary()) as unknown as {
        staff: {
          waiters: Record<string, unknown>[];
          cashiers: Record<string, unknown>[];
        };
      };

      expect(staff.waiters).toHaveLength(1);
      expect(staff.waiters[0]).toMatchObject({
        userId: world.waiterId,
        orders: 2,
        revenue: '120.00',
        cancelled: 1,
        avgCheck: '60.00',
      });
      expect(staff.cashiers).toHaveLength(1);
      expect(staff.cashiers[0]).toMatchObject({
        userId: world.cashierCtx.userId,
        payments: 1,
        amount: '80.00',
        cash: '80.00',
        card: '0.00',
      });
    });
  });
});


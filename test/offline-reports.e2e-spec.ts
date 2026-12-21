import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';
import { periodOf } from '../src/modules/reports/sales-reports.service';
import { summarize } from '../src/modules/reports/delivery-reports.service';

/// The cabinet's reports, served by the box (Rasul, 8 Dec 2026: «добавь все
/// отчеты которые в онлайн админке в локальную кассу»). The data and the
/// expected numbers are the cloud's own db specs (sales-reports.db.spec.ts,
/// delivery-reports.db.spec.ts), so the till and the cabinet are held to the
/// same figures; here they go through the box's HTTP routes.
describe('offline reports (the cabinet reports on the box)', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let token: string;
  const user: Record<string, string> = {};
  const dish: Record<string, string> = {};
  let rice = '';
  let place = '';
  let orderO1 = '';

  const server = () => fixture.app.getHttpServer();
  const get = (path: string) => request(server()).get(path).set('Authorization', `Bearer ${token}`);

  beforeAll(async () => {
    await fixture.start();
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    const prisma = fixture.prisma;
    await prisma.branch.update({ where: { id: world.branchId }, data: { timezone: 'Asia/Ashgabat' } });
    // stock.view the shared fixture already gives the till role.
    for (const name of ['reports.view']) {
      const permission = await prisma.permission.create({ data: { name, groupName: name.split('.')[0] } });
      await prisma.rolePermission.create({ data: { roleId: world.cashierCtx.roleId, permissionId: permission.id } });
    }
    token = fixture.tokenFor(world.cashierCtx);

    const { tenantId, branchId } = world;
    const tag = Date.now().toString().slice(-6);
    for (const [k, i] of [['waiterA', 1], ['waiterB', 2], ['cashier', 3], ['Guga', 4]] as const) {
      user[k] = (await prisma.user.create({ data: { tenantId, phone: `+9938${tag}${i}`, username: k } })).id;
    }
    // «Mains» живёт в папке «Kitchen»: отчёт по блюдам отдаёт папку категории,
    // чтобы касса могла свернуть категории в папки.
    const folder = await prisma.category.create({ data: { branchId, nameEn: 'Kitchen', nameRu: 'Кухня' } });
    const cat = await prisma.category.create({
      data: { branchId, nameEn: 'Mains', nameRu: 'Горячее', parentCategoryId: folder.id },
    });
    for (const k of ['plov', 'tea', 'cola', 'water']) {
      dish[k] = (
        await prisma.dish.create({
          data: { branchId, nameEn: k, price: 10, categoryId: cat.id, kitchenStationId: world.stationId } as never,
        })
      ).id;
    }

    let n = 1000;
    const order = async (
      at: string,
      o: Record<string, unknown>,
      items: [string, number, number, Record<string, unknown>?][] = [],
    ) => {
      const row = await prisma.order.create({
        data: { tenantId, branchId, orderNumber: ++n, orderType: 'DINE_IN', orderStatus: 'CLOSED', createdAt: new Date(at), ...o } as never,
      });
      for (const [k, qty, total, extra] of items) {
        await prisma.orderItem.create({
          data: { orderId: row.id, itemType: 'DISH', dishId: dish[k], nameSnapshot: k, priceSnapshot: total / qty, unitPrice: total / qty, quantity: qty, totalPrice: total, ...extra } as never,
        });
      }
      return row.id;
    };

    // ---- sales (cloud sales-reports.db.spec.ts), 10–11 Nov 2026
    // 09:00 on the 10th. Plov 2 for 80 less 10 off, tea 30; a cola sent back and not charged.
    const o1 = await order('2026-11-10T04:00:00Z', { total: 100, subtotal: 110, discountTotal: 10, guestsCount: 2, servedBy: user.waiterA, createdBy: user.waiterA }, [
      ['plov', 2, 80, { discountAmount: 10 }],
      ['tea', 1, 30],
      ['cola', 1, 15, { cancelledAt: new Date('2026-11-10T04:20:00Z'), cancelReason: 'QUALITY', cancelledBy: user.waiterA }],
    ]);
    orderO1 = o1;
    // 23:30 on the 10th, delivery.
    const o2 = await order('2026-11-10T18:30:00Z', { orderType: 'DELIVERY', total: 50, deliveryFee: 10, createdBy: user.waiterB }, [
      ['plov', 1, 40],
      ['water', 1, 5],
    ]);
    // 00:30 on the 10th in Ashgabat — still the 9th in UTC.
    await order('2026-11-09T19:30:00Z', { orderType: 'TAKEAWAY', total: 20 }, [['tea', 2, 20]]);
    // 23:30 on the 9th: the previous period.
    await order('2026-11-09T18:30:00Z', { total: 70 });
    // The 11th: one cancelled, one written off on the house.
    await order('2026-11-11T07:00:00Z', { orderStatus: 'CANCELLED', total: 45, cancelledReason: 'guest left', cancelledBy: user.waiterA, cancelledAt: new Date('2026-11-11T07:10:00Z'), createdBy: user.waiterA });
    await order('2026-11-11T08:00:00Z', { total: 0, writeOffAmount: 25, writeOffReason: 'owner guest', writeOffBy: user.waiterB, createdBy: user.waiterB });

    const pay = (orderId: string, type: string, amount: number, at: string, extra: Record<string, unknown> = {}) =>
      prisma.orderPayment.create({ data: { orderId, branchId, shiftId: world.shiftId, type, amount, createdBy: user.cashier, capturedAt: new Date(at), ...extra } as never });
    const p1 = await pay(o1, 'CASH', 100, '2026-11-10T05:00:00Z');
    await pay(o2, 'CARD', 50, '2026-11-10T18:40:00Z');
    await pay(o2, 'CARD', 999, '2026-11-10T18:39:00Z', { status: 'VOIDED' });
    await pay(o1, 'CASH', 5, '2026-11-10T06:00:00Z', { status: 'REFUNDED', refundOf: p1.id });

    // Проценты, скидка и время стола: «откуда выручка» (Расул, 17 дек 2026 —
    // «сколько получено с бара, сколько со времени столов, сколько с
    // процентов, и хорошо бы указать, с каких именно»).
    const svc = (orderId: string, o: Record<string, unknown>) =>
      prisma.orderServiceCharge.create({ data: { orderId, nameSnapshot: 'x', ...o } as never });
    await svc(o1, { nameSnapshot: 'Service', direction: 'CHARGE', chargeType: 'PERCENT', amount: 15, total: 15 });
    await svc(o1, { nameSnapshot: 'Personal', direction: 'DISCOUNT', chargeType: 'PERCENT', amount: 10, total: 11 });
    await svc(o2, { nameSnapshot: 'Service', direction: 'CHARGE', chargeType: 'PERCENT', amount: 15, total: 7 });
    // Время бильярда: такой строке принадлежит сеанс стола.
    await svc(o2, { nameSnapshot: 'Время · Бильярд 1 · 1 ч', direction: 'CHARGE', chargeType: 'FIXED', amount: 60, total: 60, tableSessionId: randomUUID() });

    // A bill of 7 put on a tab on the 10th, 3 of it paid back on the 11th;
    // one tab from before the period stays out of the period's figures.
    const debt = await prisma.debt.create({
      data: { branchId, orderId: randomUUID(), orderNumber: 77, debtorKind: 'STAFF', debtorName: 'Waiter Aman', debtorPhone: '+99361000000', amount: 7, repaidAmount: 3, createdAt: new Date('2026-11-10T09:00:00Z') },
    });
    await prisma.debtPayment.create({ data: { branchId, debtId: debt.id, type: 'CASH', amount: 3, createdBy: user.cashier, createdAt: new Date('2026-11-11T09:00:00Z') } });
    await prisma.debt.create({
      data: { branchId, orderId: randomUUID(), debtorKind: 'CUSTOMER', debtorName: 'Merdan', amount: 50, createdAt: new Date('2026-11-01T09:00:00Z') },
    });
    // Paid off and closed: only under status=closed|all.
    await prisma.debt.create({
      data: { branchId, orderId: randomUUID(), debtorKind: 'CUSTOMER', debtorName: 'Kerim', amount: 20, repaidAmount: 20, closedAt: new Date('2026-11-02T09:00:00Z'), createdAt: new Date('2026-11-01T10:00:00Z') },
    });

    // Stock: rice bought before, bought again, sold and spoiled inside the period.
    const wh = await prisma.warehouse.create({ data: { tenantId, branchId, nameEn: 'Main' } });
    place = (await prisma.storagePlace.create({ data: { branchId, warehouseId: wh.id, nameEn: 'Kitchen' } })).id;
    rice = (await prisma.stockProduct.create({ data: { branchId, tenantId, nameEn: 'Rice', baseUnit: 'G' } })).id;
    const move = (qty: number, value: number, reason: string, at: string, sourceKind: string, extra: Record<string, unknown> = {}) =>
      prisma.stockMovement.create({
        data: { id: randomUUID(), branchId, storagePlaceId: place, productId: rice, qtyDelta: qty, valueDelta: value, reason, sourceKind, sourceId: randomUUID(), occurredAt: new Date(at), ...extra } as never,
      });
    await move(1000, 50, 'PURCHASE', '2026-11-05T06:00:00Z', 'PURCHASE_LINE');
    await move(500, 25, 'PURCHASE', '2026-11-10T06:00:00Z', 'PURCHASE_LINE');
    await move(-200, 0, 'SALE', '2026-11-10T07:00:00Z', 'ORDER_ITEM');
    await move(-100, 0, 'WASTE', '2026-11-11T07:00:00Z', 'WASTE', { wasteReason: 'SPOILED' });
    await move(-300, 0, 'SALE', '2026-11-12T07:00:00Z', 'ORDER_ITEM'); // after the period

    // Journal (order_events), inside and outside the period.
    const event = (action: string, at: string, extra: Record<string, unknown> = {}) =>
      prisma.orderEvent.create({ data: { id: randomUUID(), branchId, action, occurredAt: new Date(at), ...extra } as never });
    await event('order.opened', '2026-11-10T04:00:00Z', { orderId: o1, orderNumber: 1001, actorUserId: user.waiterA, actorName: 'waiterA' });
    await event('payment.captured', '2026-11-10T05:00:00Z', { orderId: o1, orderNumber: 1001, actorUserId: user.cashier, actorName: 'cashier', amount: 100 });
    await event('order.closed', '2026-11-10T05:01:00Z', { orderId: o1, orderNumber: 1001, actorUserId: user.cashier, actorName: 'cashier' });
    await event('order.opened', '2026-11-01T05:00:00Z', { orderNumber: 999, actorUserId: user.waiterB, actorName: 'waiterB' });

    // ---- delivery (cloud delivery-reports.db.spec.ts), moved to 10–11 Oct
    // so it stays out of the sales figures above.
    const courierId = (await prisma.courier.create({ data: { userId: user.Guga, branchId, vehicleType: 'CAR' } })).id;
    const dOrder = (at: string, o: Record<string, unknown>) =>
      order(at, { orderType: 'DELIVERY', orderStatus: 'SENT_TO_KITCHEN', ...o });
    // 10th, 13:00: delivered by Guga, he earned 5 and handed over the 80 he took.
    const a = await dOrder('2026-10-10T08:00:00Z', { orderStatus: 'CLOSED', total: 80, deliveryFee: 20 });
    await prisma.delivery.create({
      data: { orderId: a, courierId, status: 'DELIVERED', courierFee: 5, cashCollected: 80, cashHandedOverAt: new Date('2026-10-10T10:00:00Z') } as never,
    });
    // 10th, 23:30 Ashgabat: delivered by Guga, 40 cash still with him.
    const b = await dOrder('2026-10-10T18:30:00Z', { orderStatus: 'CLOSED', total: 40, deliveryFee: 10 });
    await prisma.delivery.create({ data: { orderId: b, courierId, status: 'DELIVERED', courierFee: 5, cashCollected: 40 } as never });
    // 11th: never closed, no courier — the till sent it out by hand.
    await dOrder('2026-10-11T07:00:00Z', { total: 60, deliveryFee: 10 });
    // 11th: free delivery.
    await dOrder('2026-10-11T08:00:00Z', { total: 300, deliveryFee: 0 });
    // 11th: cancelled — earns nothing.
    await dOrder('2026-10-11T09:00:00Z', { orderStatus: 'CANCELLED', total: 50, deliveryFee: 10 });
    // 00:30 on the 10th in Ashgabat is the 9th in UTC: inside the period.
    await dOrder('2026-10-09T19:30:00Z', { total: 30, deliveryFee: 10 });
    // 9th: the previous period.
    await dOrder('2026-10-09T08:00:00Z', { total: 30, deliveryFee: 15 });
    // A takeaway's fee is not delivery money.
    await order('2026-10-10T09:00:00Z', { orderType: 'TAKEAWAY', total: 30, deliveryFee: 99 });
  });

  afterAll(() => fixture.stop());

  const PERIOD = '?from=2026-11-10&to=2026-11-11';

  it('periodOf: the last 7 branch days by default, bad dates refused', () => {
    const now = new Date('2026-11-20T20:30:00Z'); // 01:30 on the 21st in Ashgabat
    const p = periodOf('Asia/Ashgabat', undefined, undefined, now);
    expect([p.from, p.to, p.days]).toEqual(['2026-11-15', '2026-11-21', 7]);
    expect(p.start.toISOString()).toBe('2026-11-14T19:00:00.000Z');
    expect(() => periodOf('Asia/Ashgabat', '2026-02-30', undefined, now)).toThrow('YYYY-MM-DD');
    expect(() => periodOf('Asia/Ashgabat', '2026-11-10', '2026-11-09', now)).toThrow('starts after');
    expect(() => periodOf('Asia/Ashgabat', '2025-01-01', '2026-11-01', now)).toThrow('at most');
    expect(summarize({ orders: 4, fees: 50, feesToCafe: 0, freeOrders: 1, closedOrders: 1, closedFees: 20, courierFees: 15, cashCollected: 120, cashHandedOver: 80 }))
      .toMatchObject({ avgFee: 12.5, openOrders: 3, openFees: 30, cafeKeeps: 35, cashOnHand: 40 });
  });

  it('refuses a person without the permission, and a bad period', async () => {
    await request(server()).get(`/reports/sales${PERIOD}`).set('Authorization', `Bearer ${fixture.tokenFor(world.kitchenCtx)}`).expect(403);
    await request(server()).get(`/reports/stock/turnover`).set('Authorization', `Bearer ${fixture.tokenFor(world.kitchenCtx)}`).expect(403);
    await get('/reports/sales?from=2026-11-12&to=2026-11-10').expect(400);
  });

  it('sales: totals by the branch day, cancelled left out, money from the till, delivery fee left to the courier', async () => {
    const { body: r } = await get(`/reports/sales${PERIOD}`).expect(200);
    // The time keys are always there — null for whole days — so the till can tell a box that knows hours.
    // Box 1.1.20 on: dayStart and shifts too (null — midnight, whole days).
    expect(r.period).toEqual({ from: '2026-11-10', to: '2026-11-11', days: 2, timezone: 'Asia/Ashgabat', timeFrom: null, timeTo: null, timeMode: null, dayStart: null, shifts: null });
    expect(r.summary).toMatchObject({ revenue: 160, orders: 4, guests: 2, discounts: 10, deliveryFees: 10, writeOffs: 25, cancelledOrders: 1, cancelledAmount: 45, paid: 140, refunds: 5, onTab: 7, onTabOrders: 1, debtsRepaid: 3, debtsRepaidCount: 1, moneyIn: 138 });
    expect(r.summary.avgCheck).toBeCloseTo(40);
    expect(r.previous).toMatchObject({ revenue: 70, orders: 1 });
    expect(r.byDay.map((d: any) => [d.date, d.revenue, d.orders])).toEqual([['2026-11-10', 160, 3], ['2026-11-11', 0, 1]]);
    expect(r.byHour.map((h: any) => [h.hour, h.orders])).toEqual([[0, 1], [9, 1], [13, 1], [23, 1]]);
    expect(Object.fromEntries(r.channels.map((c: any) => [c.type, c.revenue]))).toEqual({ DINE_IN: 100, DELIVERY: 40, TAKEAWAY: 20 });
    expect(Object.fromEntries(r.payments.map((p: any) => [p.method, [p.amount, p.refunds]]))).toEqual({ CASH: [100, 5], CARD: [40, 0] });
    expect(r.currency).toBe('TMT');
    expect(Array.isArray(r.plannedPayments)).toBe(true);
  });

  it('sales: откуда выручка — станции, время столов, проценты и скидки по отдельности', async () => {
    const { body: r } = await get(`/reports/sales${PERIOD}`).expect(200);

    // Все блюда мира готовит одна станция («Bar» в общей фикстуре), и её
    // выручка — это еда без возвращённой колы: 80 − 10 + 30 + 40 + 5 + 20.
    const byStation = Object.fromEntries(r.sources.stations.map((x: any) => [x.name ?? 'без станции', x.revenue]));
    expect(byStation).toEqual({ Bar: 165 });

    // Время столов — одной суммой, не списком сеансов.
    expect(r.sources.tableTime).toMatchObject({ sessions: 1, charged: 60, deducted: 0, amount: 60 });
    // Проценты: видно, с какой именно услуги сколько пришло.
    expect(r.sources.charges.map((x: any) => [x.name, x.amount, x.orders])).toEqual([['Service', 22, 2]]);
    // И скидки — так же.
    expect(r.sources.discounts.map((x: any) => [x.name, x.amount])).toEqual([['Personal', 11]]);
  });

  it('dishes: net of line discounts, sent-back lines out, ABC by share of money', async () => {
    const { body: r } = await get(`/reports/dishes${PERIOD}`).expect(200);
    const by = Object.fromEntries(r.items.map((i: any) => [i.name, i]));
    expect(Object.keys(by).sort()).toEqual(['plov', 'tea', 'water']);
    expect(by.plov).toMatchObject({ qty: 3, revenue: 110, discount: 10, orders: 2, abc: 'A' });
    expect(by.tea).toMatchObject({ qty: 3, revenue: 50, abc: 'A' });
    expect(by.water).toMatchObject({ qty: 1, revenue: 5, abc: 'C' });
    expect(r.totals).toMatchObject({ revenue: 165, qty: 7, dishes: 3 });
    expect(r.categories).toEqual([
      expect.objectContaining({ category: 'Mains', categoryRu: 'Горячее', revenue: 165, dishes: 3 }),
    ]);
    // Папка категории — и в сводке по категориям, и у каждого блюда: касса
    // складывает категории в папки сама, без второго запроса за меню.
    const cat = r.categories[0];
    expect(cat.categoryId).toEqual(expect.any(String));
    expect(cat).toMatchObject({ folder: 'Kitchen', folderRu: 'Кухня' });
    expect(cat.folderId).toEqual(expect.any(String));
    expect(by.plov).toMatchObject({ category: 'Mains', folder: 'Kitchen', folderRu: 'Кухня' });
    expect(by.plov.categoryId).toBe(cat.categoryId);
  });

  it('staff: orders to who served or opened them, payments to who rang them up', async () => {
    const { body: r } = await get(`/reports/staff${PERIOD}`).expect(200);
    const w = Object.fromEntries(r.waiters.map((x: any) => [x.name ?? '-', [x.orders, x.revenue, x.cancelled]]));
    expect(w).toEqual({ waiterA: [1, 100, 1], waiterB: [2, 40, 0], '-': [1, 20, 0] });
    expect(r.cashiers).toEqual([expect.objectContaining({ name: 'cashier', payments: 2, amount: 140, cash: 100, card: 40, refunds: 5, debtsRepaid: 3, debtsRepaidCount: 1, received: 138 })]);
  });

  it('cancellations: the order, the sent-back line by reason, the write-off', async () => {
    const { body: r } = await get(`/reports/cancellations${PERIOD}`).expect(200);
    expect(r.totals).toEqual({ orders: 1, ordersAmount: 45, lines: 1, linesAmount: 15, writeOffs: 1, writeOffsAmount: 25 });
    expect(r.orders[0]).toMatchObject({ reason: 'guest left', by: 'waiterA' });
    expect(r.itemReasons).toEqual([{ reason: 'QUALITY', lines: 1, qty: 1, amount: 15 }]);
    expect(r.items[0]).toMatchObject({ name: 'cola', qty: 1, amount: 15, reason: 'QUALITY', by: 'waiterA' });
    expect(r.writeOffs[0]).toMatchObject({ amount: 25, reason: 'owner guest', by: 'waiterB' });
  });

  it('events: the period, the filters, one order\'s whole history', async () => {
    const { body: r } = await get(`/reports/events${PERIOD}`).expect(200);
    expect(r.events.map((e: any) => e.action)).toEqual(['order.closed', 'payment.captured', 'order.opened']);
    expect(r.events[1]).toMatchObject({ orderNumber: 1001, actorName: 'cashier', amount: 100 });
    expect(r.staff.map((s: any) => s.name)).toEqual(['cashier', 'waiterA']);
    expect(r.truncated).toBe(false);
    const { body: f } = await get(`/reports/events${PERIOD}&action=order.&userId=${user.cashier}`).expect(200);
    expect(f.events.map((e: any) => e.action)).toEqual(['order.closed']);
    const { body: one } = await get(`/reports/events?orderId=${orderO1}`).expect(200);
    expect(one.events).toHaveLength(3);
    await get('/reports/events?orderNumber=0').expect(400);
  });

  it('delivery: fees by the branch day, cancelled out, couriers from deliveries', async () => {
    const { body: r } = await get('/reports/delivery?from=2026-10-10&to=2026-10-11').expect(200);
    expect(r.summary).toMatchObject({
      orders: 5, fees: 50, freeOrders: 1, closedOrders: 2, closedFees: 30, openOrders: 3, openFees: 20,
      courierFees: 10, cafeKeeps: 40, cashCollected: 120, cashHandedOver: 80, cashOnHand: 40,
      cancelledOrders: 1, cancelledFees: 10,
    });
    expect(r.previous).toMatchObject({ orders: 1, fees: 15 });
    expect(r.byDay.map((d: any) => [d.date, d.orders, d.fees, d.courierFees])).toEqual([
      ['2026-10-10', 3, 40, 10],
      ['2026-10-11', 2, 10, 0],
    ]);
    const byCourier = Object.fromEntries(r.byCourier.map((c: any) => [c.name ?? '-', [c.orders, c.delivered, c.fees, c.courierFees, c.cashOnHand]]));
    expect(byCourier).toEqual({ Guga: [2, 2, 30, 10, 40], '-': [3, 0, 20, 0, 0] });
    expect(r.byFee).toEqual([
      { fee: 20, orders: 1, amount: 20 },
      { fee: 10, orders: 3, amount: 30 },
      { fee: 0, orders: 1, amount: 0 },
    ]);
  });

  // Hours of the day — the cloud's sales-reports.db.spec.ts cases, through HTTP.
  // Ashgabat: o1 09:00, o2 23:30 and the takeaway 00:30 on the 10th, the
  // previous period's order 23:30 on the 9th, the cancelled one 12:00 and the
  // write-off 13:00 on the 11th.
  it('hours: daily 09:00–12:00 keeps the mornings, money and the previous period too', async () => {
    const q = `${PERIOD}&timeFrom=09:00&timeTo=12:00`;
    const { body: r } = await get(`/reports/sales${q}`).expect(200);
    expect(r.period).toMatchObject({ timeFrom: '09:00', timeTo: '12:00', timeMode: 'daily' });
    expect(r.summary).toMatchObject({ revenue: 100, orders: 1, cancelledOrders: 0, writeOffs: 0, paid: 100, refunds: 5, onTab: 0, debtsRepaid: 0 });
    expect(r.previous).toMatchObject({ revenue: 0, orders: 0 });
    expect(r.byHour.map((h: any) => [h.hour, h.orders])).toEqual([[9, 1]]);
    expect((await get(`/reports/dishes${q}`).expect(200)).body.totals).toMatchObject({ revenue: 100, qty: 3 });
    expect((await get(`/reports/staff${q}`).expect(200)).body.waiters.map((w: any) => w.name)).toEqual(['waiterA']);
    expect((await get(`/reports/cancellations${q}`).expect(200)).body.totals).toEqual({ orders: 0, ordersAmount: 0, lines: 1, linesAmount: 15, writeOffs: 0, writeOffsAmount: 0 });
    const { body: e } = await get(`/reports/events${PERIOD}&timeFrom=09:00&timeTo=10:00`).expect(200);
    expect(e.events.map((x: any) => x.action)).toEqual(['order.opened']);
    expect(e.staff).toEqual([{ id: user.waiterA, name: 'waiterA', roles: [] }]);
  });

  it('hours: daily 23:00–01:00 runs past midnight; the night of the 9th is the previous period', async () => {
    const { body: r } = await get(`/reports/sales${PERIOD}&timeFrom=23:00&timeTo=01:00`).expect(200);
    expect(r.summary).toMatchObject({ revenue: 40, orders: 1, paid: 40 });
    expect(r.previous).toMatchObject({ revenue: 90, orders: 2 });
    expect(r.byDay.map((d: any) => [d.date, d.revenue, d.orders])).toEqual([['2026-11-10', 40, 1], ['2026-11-11', 0, 0]]);
    const { body: n } = await get('/reports/sales?from=2026-11-09&to=2026-11-10&timeFrom=22:00&timeTo=03:00').expect(200);
    expect(n.byDay.map((d: any) => [d.date, d.revenue, d.orders])).toEqual([['2026-11-09', 90, 2], ['2026-11-10', 40, 1]]);
  });

  it('hours: span 10th 10:00 → 11th 12:30 is one stretch; bad times refused', async () => {
    const { body: r } = await get(`/reports/sales${PERIOD}&timeFrom=10:00&timeTo=12:30&timeMode=span`).expect(200);
    expect(r.period).toMatchObject({ timeFrom: '10:00', timeTo: '12:30', timeMode: 'span' });
    expect(r.summary).toMatchObject({ revenue: 40, orders: 1, cancelledOrders: 1, writeOffs: 0, debtsRepaid: 0, onTab: 7 });
    await get(`/reports/sales${PERIOD}&timeFrom=25:00`).expect(400);
    await get(`/reports/sales${PERIOD}&timeFrom=10:00&timeMode=weekly`).expect(400);
    await get('/reports/sales?from=2026-11-10&to=2026-11-10&timeFrom=22:00&timeTo=03:00&timeMode=span').expect(400);
  });

  it('hours: delivery 22:00–02:00, the small hours on the evening before', async () => {
    const { body: r } = await get('/reports/delivery?from=2026-10-10&to=2026-10-11&timeFrom=22:00&timeTo=02:00').expect(200);
    expect(r.period).toMatchObject({ timeFrom: '22:00', timeTo: '02:00', timeMode: 'daily' });
    expect(r.summary).toMatchObject({ orders: 1, fees: 10, courierFees: 5, cancelledOrders: 0 });
    expect(r.previous).toMatchObject({ orders: 1, fees: 10 });
    expect(r.byDay.map((d: any) => [d.date, d.orders, d.fees, d.courierFees])).toEqual([
      ['2026-10-10', 1, 10, 5],
      ['2026-10-11', 0, 0, 0],
    ]);
  });

  it('debts: open by default, what is still owed, repayments, search', async () => {
    const { body: open } = await get('/reports/debts').expect(200);
    expect(open.openCount).toBe(2);
    expect(open.totalOwed).toBe('54.00');
    expect(open.debts.map((d: any) => d.debtorName)).toEqual(['Waiter Aman', 'Merdan']);
    expect(open.debts[0]).toMatchObject({ orderNumber: 77, amount: '7.00', repaidAmount: '3.00', remaining: '4.00' });
    expect(open.debts[0].payments).toEqual([expect.objectContaining({ type: 'CASH', amount: '3.00' })]);
    const { body: all } = await get('/reports/debts?status=all').expect(200);
    expect(all.debts).toHaveLength(3);
    const { body: closed } = await get('/reports/debts?status=closed').expect(200);
    expect(closed.debts.map((d: any) => d.debtorName)).toEqual(['Kerim']);
    const { body: found } = await get('/reports/debts?q=6100').expect(200);
    expect(found.debts.map((d: any) => d.debtorName)).toEqual(['Waiter Aman']);
  });

  it('stock turnover: opening + in − out = closing, priced at average cost', async () => {
    const { body: r } = await get('/reports/stock/turnover?from=2026-11-09T19:00:00Z&to=2026-11-11T18:59:59.999Z').expect(200);
    const x = r.items.find((i: any) => i.product.id === rice);
    const n = (v: string) => Number(v);
    expect([n(x.opening), n(x.purchase), n(x.sale), n(x.waste), n(x.closing)]).toEqual([1000, 500, 200, 100, 1200]);
    expect(n(x.opening) + n(x.incoming) - n(x.outgoing) + n(x.adjust)).toBe(n(x.closing));
    expect(n(x.avgCost)).toBeCloseTo(0.05);
    expect(n(x.closingValue)).toBe(60);
    expect(n(x.wasteValue)).toBe(5);
  });

  it('stock balances, movements and waste', async () => {
    const { body: balances } = await get('/reports/stock/balances').expect(200);
    const b = balances.find((row: any) => row.product.id === rice);
    expect(b.place).toMatchObject({ id: place, nameEn: 'Kitchen' });
    expect([Number(b.onHand), Number(b.value)]).toEqual([900, 45]);

    const { body: moves } = await get(`/reports/stock/movements?productId=${rice}&from=2026-11-09T19:00:00Z&to=2026-11-11T19:00:00Z`).expect(200);
    expect(moves.total).toBe(3);
    expect(moves.rows.map((m: any) => [m.reason, Number(m.qtyDelta)])).toEqual([['WASTE', -100], ['SALE', -200], ['PURCHASE', 500]]);
    expect(moves.rows[0].product).toMatchObject({ id: rice, nameEn: 'Rice' });
    const { body: wasteOnly } = await get(`/reports/stock/movements?productId=${rice}&reason=WASTE`).expect(200);
    expect(wasteOnly.total).toBe(1);

    const { body: waste } = await get('/reports/stock/waste?from=2026-11-09T19:00:00Z&to=2026-11-11T19:00:00Z').expect(200);
    expect(waste.byReason.map((r: any) => [r.reason, Number(r.quantity), Number(r.value)])).toEqual([['SPOILED', 100, 5]]);
    expect(waste.byProduct.map((r: any) => [r.product.id, Number(r.quantity), Number(r.value)])).toEqual([[rice, 100, 5]]);
  });

  it('dashboard: money really received today — till less delivery fee less refunds, plus debts paid back', async () => {
    const prisma = fixture.prisma;
    const { tenantId, branchId } = world;
    const now = new Date();
    let n = 5000;
    const mk = (o: Record<string, unknown>) =>
      prisma.order.create({ data: { tenantId, branchId, orderNumber: ++n, orderType: 'DINE_IN', orderStatus: 'CLOSED', createdAt: now, ...o } as never });
    const a = await mk({ total: 100, guestsCount: 3 });
    const b = await mk({ orderType: 'DELIVERY', total: 60, deliveryFee: 10, guestsCount: 1 });
    await prisma.orderItem.create({
      data: { orderId: a.id, itemType: 'DISH', dishId: dish.plov, nameSnapshot: 'plov', priceSnapshot: 50, unitPrice: 50, quantity: 2, totalPrice: 100 } as never,
    });
    const pay = (orderId: string, type: string, amount: number, extra: Record<string, unknown> = {}) =>
      prisma.orderPayment.create({ data: { orderId, branchId, shiftId: world.shiftId, type, amount, createdBy: user.cashier, capturedAt: now, ...extra } as never });
    const pa = await pay(a.id, 'CASH', 100);
    await pay(b.id, 'CARD', 60);
    await pay(a.id, 'CASH', 5, { status: 'REFUNDED', refundOf: pa.id });
    const debt = await prisma.debt.findFirstOrThrow({ where: { branchId, debtorName: 'Merdan' } });
    await prisma.debtPayment.create({ data: { branchId, debtId: debt.id, type: 'CASH', amount: 7, createdAt: now } });

    const { body: r } = await get('/reports/dashboard?range=today').expect(200);
    expect([r.range, r.days, r.currency]).toEqual(['today', 1, 'TMT']);
    // 100 + (60 − 10 fee) − 5 refund + 7 debt paid back.
    expect(r.kpis.revenue).toMatchObject({ value: 152, debts: 7 });
    expect(r.kpis.orders.value).toBe(2);
    expect(r.kpis.guests.value).toBe(4);
    expect(r.kpis.avgOrder.value).toBeCloseTo(72.5);
    expect(r.revenueByDay).toHaveLength(1);
    expect(r.revenueByDay[0]).toMatchObject({ revenue: 152, orders: 2 });
    expect(Object.fromEntries(r.channels.map((c: any) => [c.type, c.revenue]))).toEqual({ DINE_IN: 100, DELIVERY: 50 });
    expect(r.topDishes[0]).toMatchObject({ name: 'plov', qty: 2, revenue: 100 });
    expect(r.recentOrders).toHaveLength(8);
    expect(Array.isArray(r.statusCounts)).toBe(true);
    expect(Array.isArray(r.upcomingReservations)).toBe(true);

    // Anything but today/30d is the week, as in the cabinet.
    const { body: week } = await get('/reports/dashboard?range=bogus').expect(200);
    expect([week.range, week.days]).toEqual(['7d', 7]);
  });

  it('leaves the old summary report alone', async () => {
    await get('/reports/summary?period=today').expect(200);
  });
});

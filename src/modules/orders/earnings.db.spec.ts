import { PrismaClient } from '@prisma/client';
import { OrdersService } from './orders.service';

/**
 * «Мой заработок» against a real database (#172): the same rule as the
 * cabinet's Reports → Bonuses — closed orders only, the service charge in
 * proportion to what the guest paid, the waiter's own orders only.
 *
 *   EARNINGS_TEST_DATABASE_URL=postgresql://…/scratch npx jest earnings.db
 */
const url = process.env.EARNINGS_TEST_DATABASE_URL;
const withDb = url ? describe : describe.skip;

withDb('earnings on Postgres', () => {
  let prisma: PrismaClient;
  let svc: OrdersService;
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url } } });
    // Only prisma is used by earnings(); the rest of the service is not touched.
    svc = new (OrdersService as any)(prisma);
    const tag = Date.now().toString().slice(-7);
    const tenant = await prisma.tenant.create({ data: { name: `Earn ${tag}` } });
    const branch = await prisma.branch.create({ data: { tenantId: tenant.id, name: 'B', waiterServiceSharePercent: 30, timezone: 'Asia/Ashgabat' } });
    ids.branch = branch.id;
    ids.tenant = tenant.id;
    const waiter = await prisma.role.upsert({ where: { name: 'WAITER' }, update: {}, create: { name: 'WAITER', scope: 'BRANCH' } as never });
    ids.role = waiter.id;
    const mk = (i: number) => prisma.user.create({ data: { tenantId: tenant.id, phone: `+9936${tag}${i}`, username: `u${i}${tag}` } as never });
    const a = await mk(1), c = await mk(2);
    ids.a = a.id;
    let n = 0;
    const order = (x: Record<string, unknown>) =>
      prisma.order.create({ data: { tenantId: tenant.id, branchId: branch.id, orderNumber: ++n, orderType: 'DINE_IN', orderStatus: 'CLOSED', closedAt: new Date(), ...x } as never });
    // Served by A, 5 of 100 refunded → 10 × 0.95 = 9.50.
    const o1 = await order({ servedBy: a.id, createdBy: c.id, taxTotal: 10, total: 100 });
    const shift = await prisma.shift.create({ data: { branchId: branch.id, openedBy: c.id, openingCash: 0 } as never });
    const p1 = await prisma.orderPayment.create({ data: { orderId: o1.id, branchId: branch.id, shiftId: shift.id, type: 'CASH', amount: 100, createdBy: c.id } as never });
    await prisma.orderPayment.create({ data: { orderId: o1.id, branchId: branch.id, shiftId: shift.id, type: 'CASH', amount: -5, status: 'REFUNDED', refundOf: p1.id, createdBy: c.id } as never });
    // Opened by A, nobody served: half written off → 4 × 0.5 = 2.
    await order({ servedBy: null, createdBy: a.id, taxTotal: 4, total: 40, writeOffAmount: 20 });
    // Served by a colleague, though A opened it: not A's.
    await order({ servedBy: c.id, createdBy: a.id, taxTotal: 100, total: 1000 });
    // A's, still open: not paid yet.
    await order({ servedBy: a.id, orderStatus: 'OPEN', closedAt: null, taxTotal: 7, total: 70 });
  });

  afterAll(async () => prisma?.$disconnect());

  it('counts the waiter\'s closed orders, in proportion to what was paid, and takes 30 %', async () => {
    const r = await svc.earnings({ branchId: ids.branch, userId: ids.a, roleId: ids.role } as never);
    expect(r.sharePercent).toBe(30);
    expect(r.allTime).toEqual({ orders: 2, serviceCharge: '3.45', serviceCollected: '11.50', waiterShare: '3.45', turnover: '140.00' });
    expect(r.today).toEqual(r.allTime);
  });

  it('puts a late bill on the day it was opened, as the cabinet does', async () => {
    // Opened yesterday, closed just now: in allTime, not in today.
    await prisma.order.create({
      data: { tenantId: ids.tenant, branchId: ids.branch, orderNumber: 99, orderType: 'DINE_IN', orderStatus: 'CLOSED',
        createdAt: new Date(Date.now() - 36 * 3600_000), closedAt: new Date(), servedBy: ids.a, taxTotal: 1, total: 10 } as never,
    });
    const r = await svc.earnings({ branchId: ids.branch, userId: ids.a, roleId: ids.role } as never);
    expect(r.allTime).toMatchObject({ orders: 3, serviceCollected: '12.50' });
    expect(r.today).toMatchObject({ orders: 2, serviceCollected: '11.50' });
  });

  it('shows the whole charge while the percent is not set', async () => {
    await prisma.branch.update({ where: { id: ids.branch }, data: { waiterServiceSharePercent: 0 } });
    const r = await svc.earnings({ branchId: ids.branch, userId: ids.a, roleId: ids.role } as never);
    expect(r.today).toMatchObject({ serviceCharge: '11.50', serviceCollected: '11.50', waiterShare: '0.00' });
  });
});

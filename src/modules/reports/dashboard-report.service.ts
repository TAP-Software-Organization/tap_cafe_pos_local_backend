import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../common/prisma/prisma.service';

import { NET_TOTAL, tillPayments } from './sales-reports.service';
import { startOfDayIn } from './zoned-day';

/**
 * The cabinet's «Сводка», on the box: a port of the cloud's
 * `BranchAdminService.dashboard()` (apps/gateway/src/modules/cafe/
 * branch-admin.service.ts) — same SQL, same JSON — so the till can show it
 * with the internet down. Change one, change the other.
 */
@Injectable()
export class DashboardReportService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * The owner's dashboard: sales, orders and guests for a period with a delta on
   * the one before it, plus the shape of the business — revenue trend, the busy
   * hours, dine-in/delivery split, how people pay, the dishes that actually earn,
   * live order load, recent orders and the bookings still to come.
   */
  async dashboard(branchId: string, range: 'today' | '7d' | '30d' = '7d') {
    const days = range === 'today' ? 1 : range === '30d' ? 30 : 7;
    const now = new Date();
    // Days, hours and weekdays are the branch's, named explicitly — the server
    // and its database session run on UTC (see zoned-day.ts).
    const branchRow = await this.prisma.branch.findUnique({ where: { id: branchId }, select: { timezone: true, deliveryFeeToCafe: true } });
    const tz = branchRow?.timezone ?? 'Asia/Ashgabat';
    // Whose the delivery fee is decides the order (12 Dec 2026), else the
    // branch: when it is the cafe's it is revenue too. Groups come split by
    // the order's choice and are folded back into one row per key.
    const branchKeeps = branchRow?.deliveryFeeToCafe === true;
    const fold = <K extends string | null>(
      rows: { key: K; toCafe: boolean | null; count: number; total: unknown; fee: unknown }[],
    ) => {
      const out = new Map<K, { orders: number; revenue: number }>();
      for (const r of rows) {
        const cur = out.get(r.key) ?? { orders: 0, revenue: 0 };
        const fee = (r.toCafe ?? branchKeeps) ? 0 : Number(r.fee ?? 0);
        out.set(r.key, { orders: cur.orders + r.count, revenue: cur.revenue + Number(r.total ?? 0) - fee });
      }
      return [...out.entries()];
    };
    const start = startOfDayIn(tz, now, days - 1);
    const prevStart = startOfDayIn(tz, now, 2 * days - 1);
    const ACTIVE = ['PENDING', 'OPEN', 'SENT_TO_KITCHEN', 'COOKING', 'READY', 'SERVED', 'OUT_FOR_DELIVERY'];

    // Money really taken, by when it was taken (Rasul, 8 Dec 2026): the
    // till's payments less the delivery fee couriers keep (none when the
    // branch takes the fee itself), less refunds, plus
    // debts paid back. An unpaid order, a debt still owed or a write-off is
    // no money yet. Orders and guests are the orders that brought money in.
    const money = (from: Date, to: Date) =>
      this.prisma.$queryRaw<{ date: string; money: number; debts: number; orderMoney: number; orders: number; guests: number }[]>`
        WITH ${tillPayments(branchId, from, to)},
        m AS (
          SELECT (COALESCE(pn.captured_at, pn.created_at) AT TIME ZONE ${tz})::date AS d,
                 CASE WHEN pn.refund_of IS NULL THEN pn.net ELSE -ABS(pn.amount) END AS amt,
                 CASE WHEN pn.refund_of IS NULL THEN pn.order_id END AS order_id,
                 false AS debt
          FROM pn
          UNION ALL
          SELECT (dp.created_at AT TIME ZONE ${tz})::date, dp.amount, NULL, true
          FROM debt_payments dp
          WHERE dp.branch_id = ${branchId}::uuid AND dp.created_at >= ${from} AND dp.created_at < ${to}
        ),
        g AS (
          SELECT m.d, SUM(o.guests_count) AS guests
          FROM (SELECT DISTINCT d, order_id FROM m WHERE order_id IS NOT NULL) m
          JOIN orders o ON o.id = m.order_id
          GROUP BY m.d
        )
        SELECT to_char(m.d, 'YYYY-MM-DD') AS date,
               COALESCE(SUM(m.amt), 0)::float AS money,
               COALESCE(SUM(m.amt) FILTER (WHERE m.debt), 0)::float AS debts,
               COALESCE(SUM(m.amt) FILTER (WHERE NOT m.debt), 0)::float AS "orderMoney",
               COUNT(DISTINCT m.order_id)::int AS orders,
               COALESCE(MAX(g.guests), 0)::int AS guests
        FROM m LEFT JOIN g ON g.d = m.d
        GROUP BY m.d ORDER BY m.d`;

    const kpi = async (from: Date, to: Date) => {
      const days = await money(from, to);
      const sum = (k: 'money' | 'debts' | 'orderMoney' | 'orders' | 'guests') => days.reduce((s, r) => s + Number(r[k] ?? 0), 0);
      return { revenue: sum('money'), debts: sum('debts'), orderMoney: sum('orderMoney'), orders: sum('orders'), guests: sum('guests'), days };
    };

    const [cur, prev, revenueByDay, ordersByHour, channels, payments, topDishes, statusRows, recent, reservations] =
      await Promise.all([
        kpi(start, new Date(now.getTime() + 1000)),
        kpi(prevStart, start),
        this.prisma.$queryRaw<{ date: string }[]>`
          SELECT to_char(d.day, 'YYYY-MM-DD') AS date
          FROM generate_series((${start}::timestamptz AT TIME ZONE ${tz})::date,
                               (${now}::timestamptz AT TIME ZONE ${tz})::date, '1 day') d(day)
          ORDER BY d.day`,
        this.prisma.$queryRaw<{ hour: number; orders: number; revenue: number }[]>`
          SELECT EXTRACT(HOUR FROM created_at AT TIME ZONE ${tz})::int AS hour, COUNT(*)::int AS orders,
                 COALESCE(SUM(${NET_TOTAL}), 0)::float AS revenue
          FROM orders
          WHERE branch_id = ${branchId}::uuid AND order_status <> 'CANCELLED' AND created_at >= ${start}
          GROUP BY 1 ORDER BY 1`,
        this.prisma.order.groupBy({
          by: ['orderType', 'deliveryFeeToCafe'],
          where: { branchId, orderStatus: { not: 'CANCELLED' }, createdAt: { gte: start } },
          _count: { _all: true },
          _sum: { total: true, deliveryFee: true },
        }),
        this.prisma.order.groupBy({
          by: ['paymentMethod', 'deliveryFeeToCafe'],
          where: { branchId, orderStatus: { not: 'CANCELLED' }, createdAt: { gte: start } },
          _count: { _all: true },
          _sum: { total: true, deliveryFee: true },
        }),
        // nameRu/nameTm: the translated snapshots, so the dashboard follows
        // the cabinet language (optional; `name` stays the base name).
        this.prisma.$queryRaw<{ name: string; nameRu: string | null; nameTm: string | null; qty: number; revenue: number }[]>`
          SELECT oi.name_snapshot AS name, MAX(oi.name_ru_snapshot) AS "nameRu", MAX(oi.name_tm_snapshot) AS "nameTm",
                 SUM(oi.quantity)::int AS qty,
                 COALESCE(SUM(oi.total_price), 0)::float AS revenue
          FROM order_items oi JOIN orders o ON o.id = oi.order_id
          WHERE o.branch_id = ${branchId}::uuid AND o.order_status <> 'CANCELLED' AND o.created_at >= ${start}
          GROUP BY oi.name_snapshot ORDER BY revenue DESC LIMIT 8`,
        this.prisma.order.groupBy({
          by: ['orderStatus'],
          where: { branchId, orderStatus: { in: ACTIVE as any } },
          _count: { _all: true },
        }),
        this.prisma.order.findMany({
          where: { branchId },
          orderBy: { createdAt: 'desc' },
          take: 8,
          select: { id: true, orderNumber: true, publicNumber: true, total: true, orderType: true, orderStatus: true, customerName: true, createdAt: true },
        }),
        this.prisma.reservation.findMany({
          where: { branchId, reservedFor: { gte: now }, status: { in: ['PENDING', 'CONFIRMED'] } },
          orderBy: { reservedFor: 'asc' },
          take: 6,
          select: { id: true, reservedFor: true, guestsCount: true, customerNameSnapshot: true, status: true, table: { select: { name: true } } },
        }),
      ]);

    return {
      range,
      days,
      currency: 'TMT',
      kpis: {
        revenue: { value: cur.revenue, prev: prev.revenue, debts: cur.debts },
        orders: { value: cur.orders, prev: prev.orders },
        guests: { value: cur.guests, prev: prev.guests },
        avgOrder: {
          value: cur.orders ? cur.orderMoney / cur.orders : 0,
          prev: prev.orders ? prev.orderMoney / prev.orders : 0,
        },
      },
      revenueByDay: revenueByDay.map((r) => {
        const m = cur.days.find((x) => x.date === r.date);
        return { date: r.date, revenue: Number(m?.money ?? 0), orders: Number(m?.orders ?? 0) };
      }),
      ordersByHour,
      channels: fold(channels.map((c) => ({ key: c.orderType, toCafe: c.deliveryFeeToCafe, count: c._count._all, total: c._sum.total, fee: c._sum.deliveryFee }))).map(
        ([type, v]) => ({ type, ...v }),
      ),
      payments: fold(payments.map((p) => ({ key: p.paymentMethod ?? 'UNKNOWN', toCafe: p.deliveryFeeToCafe, count: p._count._all, total: p._sum.total, fee: p._sum.deliveryFee }))).map(
        ([method, v]) => ({ method, ...v }),
      ),
      topDishes,
      statusCounts: statusRows.map((s) => ({ status: s.orderStatus, count: s._count._all })),
      recentOrders: recent.map((o) => ({
        id: o.id,
        number: o.orderNumber,
        publicNumber: o.publicNumber,
        total: Number(o.total),
        type: o.orderType,
        status: o.orderStatus,
        customer: o.customerName,
        at: o.createdAt,
      })),
      upcomingReservations: reservations.map((r) => ({
        id: r.id,
        at: r.reservedFor,
        guests: r.guestsCount,
        customer: r.customerNameSnapshot,
        status: r.status,
        table: r.table?.name ?? null,
      })),
    };
  }
}

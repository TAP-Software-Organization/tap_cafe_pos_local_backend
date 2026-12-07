import { BadRequestException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service';

import { startOfDayIn } from './zoned-day';

/**
 * The cabinet's «Отчёты» (sales, dishes, staff, cancellations), on the box.
 *
 * A port of the cloud's apps/gateway/src/modules/cafe/sales-reports.service.ts
 * (same SQL, same JSON), so the till shows the cabinet's reports with the
 * internet down (Rasul, 8 Dec 2026). Change one, change the other.
 *
 * Read-only SQL over the box's own rows. The rules match the
 * dashboard's so the two never disagree: an order counts where it was
 * created, by the branch's own calendar, and a cancelled order earns
 * nothing. Days are the branch's (`zoned-day.ts`) — the server runs on UTC.
 */
export type Period = { tz: string; from: string; to: string; start: Date; end: Date; prevStart: Date; days: number };

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_DAYS = 366;
/** An order line the guest is not paying for: taken off the bill, not charged. */
const LINE_LIVE = Prisma.sql`(oi.cancelled_at IS NULL OR oi.charge_guest)`;

const num = (v: unknown) => Number(v ?? 0) || 0;

/**
 * What an order earns the cafe: its total without the delivery fee. Couriers
 * keep the delivery fee (Rasul, 8 Dec 2026), so it is not the cafe's revenue;
 * «Отчёты → Доставка» shows it on its own.
 */
export const NET_TOTAL = Prisma.sql`(total - COALESCE(delivery_fee, 0))`;
export const NET_TOTAL_O = Prisma.sql`(o.total - COALESCE(o.delivery_fee, 0))`;

/**
 * The till's payments in [from, to) as `pw`, each with `net`: the amount
 * less the part of it that was the delivery fee — money the courier keeps,
 * not money in the till. An order's fee comes off its latest payment, and
 * only as much of it as was really paid (a courier who hands over the order
 * price alone paid no fee through the till).
 */
export function tillPayments(branchId: string, from: Date, to: Date) {
  return Prisma.sql`
    pw AS (
      SELECT op.* FROM order_payments op
      WHERE op.branch_id = ${branchId}::uuid
        AND (op.status = 'CAPTURED' OR op.refund_of IS NOT NULL)
        AND COALESCE(op.captured_at, op.created_at) >= ${from} AND COALESCE(op.captured_at, op.created_at) < ${to}
    ),
    paid AS (
      SELECT p.order_id, SUM(p.amount) AS cap,
             (array_agg(p.id ORDER BY COALESCE(p.captured_at, p.created_at) DESC, p.id DESC))[1] AS last_id
      FROM order_payments p
      WHERE p.order_id IN (SELECT order_id FROM pw) AND p.status = 'CAPTURED' AND p.refund_of IS NULL
      GROUP BY p.order_id
    ),
    fee AS (
      SELECT o.id AS order_id, paid.last_id,
             LEAST(o.delivery_fee, GREATEST(0, paid.cap - (o.total - o.delivery_fee))) AS fee
      FROM orders o JOIN paid ON paid.order_id = o.id
      WHERE o.delivery_fee > 0
    ),
    pn AS (
      SELECT pw.*, pw.amount - CASE WHEN pw.id = fee.last_id THEN LEAST(fee.fee, pw.amount) ELSE 0 END AS net
      FROM pw LEFT JOIN fee ON fee.order_id = pw.order_id
    )`;
}

@Injectable()
export class SalesReportsService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * `from`/`to` are the branch's calendar dates, both included. Missing ones
   * give the last 7 days; the previous period is the same length right before.
   */
  async period(branchId: string, from?: string, to?: string, now = new Date()): Promise<Period> {
    const tz =
      (await this.prisma.branch.findUnique({ where: { id: branchId }, select: { timezone: true } }))?.timezone ??
      'Asia/Ashgabat';
    return periodOf(tz, from, to, now);
  }

  // ---------------------------------------------------------------- sales

  async sales(branchId: string, p: Period) {
    const { tz, start, end, prevStart } = p;
    const [cur, prev, byDay, byHour, byWeekday, channels, payments, plannedPay, cancelled, tabs] = await Promise.all([
      this.totals(branchId, start, end),
      this.totals(branchId, prevStart, start),
      this.prisma.$queryRaw<{ date: string; revenue: number; orders: number; guests: number; discounts: number }[]>`
        SELECT to_char(d.day, 'YYYY-MM-DD') AS date,
               COALESCE(SUM(${NET_TOTAL_O}), 0)::float AS revenue,
               COUNT(o.id)::int AS orders,
               COALESCE(SUM(o.guests_count), 0)::int AS guests,
               COALESCE(SUM(o.discount_total), 0)::float AS discounts
        FROM generate_series(${p.from}::date, ${p.to}::date, '1 day') d(day)
        LEFT JOIN orders o ON o.branch_id = ${branchId}::uuid
          AND o.order_status <> 'CANCELLED'
          AND o.created_at >= ${start} AND o.created_at < ${end}
          AND (o.created_at AT TIME ZONE ${tz})::date = d.day
        GROUP BY d.day ORDER BY d.day`,
      this.prisma.$queryRaw<{ hour: number; orders: number; revenue: number }[]>`
        SELECT EXTRACT(HOUR FROM created_at AT TIME ZONE ${tz})::int AS hour,
               COUNT(*)::int AS orders, COALESCE(SUM(${NET_TOTAL}), 0)::float AS revenue
        FROM orders
        WHERE branch_id = ${branchId}::uuid AND order_status <> 'CANCELLED'
          AND created_at >= ${start} AND created_at < ${end}
        GROUP BY 1 ORDER BY 1`,
      this.prisma.$queryRaw<{ weekday: number; orders: number; revenue: number }[]>`
        SELECT EXTRACT(ISODOW FROM created_at AT TIME ZONE ${tz})::int AS weekday,
               COUNT(*)::int AS orders, COALESCE(SUM(${NET_TOTAL}), 0)::float AS revenue
        FROM orders
        WHERE branch_id = ${branchId}::uuid AND order_status <> 'CANCELLED'
          AND created_at >= ${start} AND created_at < ${end}
        GROUP BY 1 ORDER BY 1`,
      this.prisma.$queryRaw<{ type: string; orders: number; revenue: number; guests: number }[]>`
        SELECT order_type::text AS type, COUNT(*)::int AS orders,
               COALESCE(SUM(${NET_TOTAL}), 0)::float AS revenue, COALESCE(SUM(guests_count), 0)::int AS guests
        FROM orders
        WHERE branch_id = ${branchId}::uuid AND order_status <> 'CANCELLED'
          AND created_at >= ${start} AND created_at < ${end}
        GROUP BY 1 ORDER BY revenue DESC`,
      // Money the till actually took, by when it was taken. A refund is its own
      // row pointing at the payment it returns.
      this.prisma.$queryRaw<{ method: string; payments: number; amount: number; refunds: number }[]>`
        WITH ${tillPayments(branchId, start, end)}
        SELECT type::text AS method,
               COUNT(*) FILTER (WHERE refund_of IS NULL)::int AS payments,
               COALESCE(SUM(net) FILTER (WHERE refund_of IS NULL), 0)::float AS amount,
               COALESCE(SUM(ABS(amount)) FILTER (WHERE refund_of IS NOT NULL), 0)::float AS refunds
        FROM pn
        GROUP BY 1 ORDER BY amount DESC`,
      // What guests said they would pay with — the only payment data an order
      // has when the box has not sent its till rows (or there is no till).
      this.prisma.$queryRaw<{ method: string; orders: number; revenue: number }[]>`
        SELECT COALESCE(payment_method::text, 'UNKNOWN') AS method, COUNT(*)::int AS orders,
               COALESCE(SUM(${NET_TOTAL}), 0)::float AS revenue
        FROM orders
        WHERE branch_id = ${branchId}::uuid AND order_status <> 'CANCELLED'
          AND created_at >= ${start} AND created_at < ${end}
        GROUP BY 1 ORDER BY revenue DESC`,
      this.prisma.$queryRaw<{ orders: number; amount: number }[]>`
        SELECT COUNT(*)::int AS orders, COALESCE(SUM(total), 0)::float AS amount
        FROM orders
        WHERE branch_id = ${branchId}::uuid AND order_status = 'CANCELLED'
          AND created_at >= ${start} AND created_at < ${end}`,
      // Bills put on a tab in the period, and debts paid back in it — by when
      // each happened (Rasul, 8 Dec 2026: «оплаченные и в долг»).
      this.prisma.$queryRaw<{ onTab: number; onTabOrders: number; repaid: number; repaidCount: number }[]>`
        SELECT (SELECT COALESCE(SUM(amount), 0) FROM debts
                 WHERE branch_id = ${branchId}::uuid AND created_at >= ${start} AND created_at < ${end})::float AS "onTab",
               (SELECT COUNT(*) FROM debts
                 WHERE branch_id = ${branchId}::uuid AND created_at >= ${start} AND created_at < ${end})::int AS "onTabOrders",
               (SELECT COALESCE(SUM(amount), 0) FROM debt_payments
                 WHERE branch_id = ${branchId}::uuid AND created_at >= ${start} AND created_at < ${end})::float AS repaid,
               (SELECT COUNT(*) FROM debt_payments
                 WHERE branch_id = ${branchId}::uuid AND created_at >= ${start} AND created_at < ${end})::int AS "repaidCount"`,
    ]);
    const paid = payments.reduce((s, r) => s + r.amount, 0);
    const refunds = payments.reduce((s, r) => s + r.refunds, 0);
    const tab = tabs[0];

    return {
      period: periodOut(p),
      currency: 'TMT',
      summary: {
        ...cur,
        cancelledOrders: cancelled[0]?.orders ?? 0,
        cancelledAmount: num(cancelled[0]?.amount),
        paid,
        refunds,
        onTab: num(tab?.onTab),
        onTabOrders: tab?.onTabOrders ?? 0,
        debtsRepaid: num(tab?.repaid),
        debtsRepaidCount: tab?.repaidCount ?? 0,
        // Money really in: the till's payments (no delivery fee) less
        // refunds, plus debts paid back — the Сводка's figure.
        moneyIn: paid - refunds + num(tab?.repaid),
      },
      previous: prev,
      byDay,
      byHour,
      byWeekday,
      channels,
      payments,
      plannedPayments: plannedPay,
    };
  }

  private async totals(branchId: string, from: Date, to: Date) {
    const [r] = await this.prisma.$queryRaw<
      { revenue: number; orders: number; guests: number; subtotal: number; discounts: number; deliveryFees: number; bookingFees: number; tax: number; writeOffs: number }[]
    >`
      SELECT COALESCE(SUM(${NET_TOTAL}), 0)::float AS revenue,
             COUNT(*)::int AS orders,
             COALESCE(SUM(guests_count), 0)::int AS guests,
             COALESCE(SUM(subtotal), 0)::float AS subtotal,
             COALESCE(SUM(discount_total), 0)::float AS discounts,
             COALESCE(SUM(delivery_fee), 0)::float AS "deliveryFees",
             COALESCE(SUM(booking_fee), 0)::float AS "bookingFees",
             COALESCE(SUM(tax_total), 0)::float AS tax,
             COALESCE(SUM(write_off_amount), 0)::float AS "writeOffs"
      FROM orders
      WHERE branch_id = ${branchId}::uuid AND order_status <> 'CANCELLED'
        AND created_at >= ${from} AND created_at < ${to}`;
    const orders = r?.orders ?? 0;
    return {
      revenue: num(r?.revenue),
      orders,
      guests: r?.guests ?? 0,
      avgCheck: orders ? num(r?.revenue) / orders : 0,
      subtotal: num(r?.subtotal),
      discounts: num(r?.discounts),
      deliveryFees: num(r?.deliveryFees),
      bookingFees: num(r?.bookingFees),
      tax: num(r?.tax),
      writeOffs: num(r?.writeOffs),
    };
  }

  // ---------------------------------------------------------------- dishes

  /**
   * Every dish and combo sold in the period, with its category and an ABC
   * class: A earns the first 80% of the money, B the next 15%, C the rest.
   * Lines taken off the bill are left out unless the guest was charged.
   */
  async dishes(branchId: string, p: Period) {
    const rows = await this.prisma.$queryRaw<
      { key: string; dishId: string | null; kind: string; name: string; nameRu: string | null; nameTm: string | null; category: string | null; categoryRu: string | null; categoryTm: string | null; qty: number; orders: number; gross: number; discount: number }[]
    >`
      SELECT COALESCE(oi.dish_id::text, oi.combo_id::text, oi.name_snapshot) AS key,
             MAX(oi.dish_id::text) AS "dishId",
             MAX(oi.item_type::text) AS kind,
             MAX(oi.name_snapshot) AS name, MAX(oi.name_ru_snapshot) AS "nameRu", MAX(oi.name_tm_snapshot) AS "nameTm",
             MAX(c.name_en) AS category, MAX(c.name_ru) AS "categoryRu", MAX(c.name_tm) AS "categoryTm",
             SUM(oi.quantity)::int AS qty,
             COUNT(DISTINCT oi.order_id)::int AS orders,
             COALESCE(SUM(oi.total_price), 0)::float AS gross,
             COALESCE(SUM(oi.discount_amount), 0)::float AS discount
      FROM order_items oi
      JOIN orders o ON o.id = oi.order_id
      LEFT JOIN dishes d ON d.id = oi.dish_id
      LEFT JOIN categories c ON c.id = d.category_id
      WHERE o.branch_id = ${branchId}::uuid AND o.order_status <> 'CANCELLED'
        AND o.created_at >= ${p.start} AND o.created_at < ${p.end}
        AND ${LINE_LIVE}
      GROUP BY 1`;

    const items = rows
      .map((r) => {
        const revenue = num(r.gross) - num(r.discount);
        return { ...r, gross: num(r.gross), discount: num(r.discount), revenue, avgPrice: r.qty ? revenue / r.qty : 0 };
      })
      .sort((a, b) => b.revenue - a.revenue || b.qty - a.qty);
    const total = items.reduce((s, r) => s + r.revenue, 0);
    let run = 0;
    const withAbc = items.map((r) => {
      const share = total ? r.revenue / total : 0;
      // Classed by where the dish starts, so the dish that crosses 80% is still A.
      const abc = run < 0.8 ? 'A' : run < 0.95 ? 'B' : 'C';
      run += share;
      return { ...r, share, abc };
    });

    const cats = new Map<string, { category: string | null; categoryRu: string | null; categoryTm: string | null; qty: number; revenue: number; dishes: number }>();
    for (const r of withAbc) {
      const k = r.category ?? '';
      const c = cats.get(k) ?? { category: r.category, categoryRu: r.categoryRu, categoryTm: r.categoryTm, qty: 0, revenue: 0, dishes: 0 };
      c.qty += r.qty;
      c.revenue += r.revenue;
      c.dishes += 1;
      cats.set(k, c);
    }

    return {
      period: periodOut(p),
      currency: 'TMT',
      totals: { revenue: total, qty: withAbc.reduce((s, r) => s + r.qty, 0), discount: withAbc.reduce((s, r) => s + r.discount, 0), dishes: withAbc.length },
      items: withAbc,
      categories: [...cats.values()].map((c) => ({ ...c, share: total ? c.revenue / total : 0 })).sort((a, b) => b.revenue - a.revenue),
    };
  }

  // ---------------------------------------------------------------- staff

  /**
   * Who sold and who took the money. An order is the waiter's who served it,
   * else whoever opened it; a payment is the cashier's who rang it up.
   */
  async staff(branchId: string, p: Period) {
    const [waiters, cashiers, repaid] = await Promise.all([
      this.prisma.$queryRaw<{ userId: string | null; name: string | null; phone: string | null; orders: number; revenue: number; guests: number; cancelled: number; discounts: number }[]>`
        SELECT u.id::text AS "userId", MAX(u.username) AS name, MAX(u.phone) AS phone,
               COUNT(*) FILTER (WHERE o.order_status <> 'CANCELLED')::int AS orders,
               COALESCE(SUM(${NET_TOTAL_O}) FILTER (WHERE o.order_status <> 'CANCELLED'), 0)::float AS revenue,
               COALESCE(SUM(o.guests_count) FILTER (WHERE o.order_status <> 'CANCELLED'), 0)::int AS guests,
               COUNT(*) FILTER (WHERE o.order_status = 'CANCELLED')::int AS cancelled,
               COALESCE(SUM(o.discount_total) FILTER (WHERE o.order_status <> 'CANCELLED'), 0)::float AS discounts
        FROM orders o
        LEFT JOIN users u ON u.id = COALESCE(o.served_by, o.created_by)
        WHERE o.branch_id = ${branchId}::uuid AND o.created_at >= ${p.start} AND o.created_at < ${p.end}
        GROUP BY u.id ORDER BY revenue DESC`,
      this.prisma.$queryRaw<{ userId: string | null; name: string | null; phone: string | null; payments: number; amount: number; cash: number; card: number; giftCard: number; refunds: number }[]>`
        WITH ${tillPayments(branchId, p.start, p.end)}
        SELECT u.id::text AS "userId", MAX(u.username) AS name, MAX(u.phone) AS phone,
               COUNT(*) FILTER (WHERE op.refund_of IS NULL)::int AS payments,
               COALESCE(SUM(op.net) FILTER (WHERE op.refund_of IS NULL), 0)::float AS amount,
               COALESCE(SUM(op.net) FILTER (WHERE op.refund_of IS NULL AND op.type = 'CASH'), 0)::float AS cash,
               COALESCE(SUM(op.net) FILTER (WHERE op.refund_of IS NULL AND op.type = 'CARD'), 0)::float AS card,
               COALESCE(SUM(op.net) FILTER (WHERE op.refund_of IS NULL AND op.type = 'GIFT_CARD'), 0)::float AS "giftCard",
               COALESCE(SUM(ABS(op.amount)) FILTER (WHERE op.refund_of IS NOT NULL), 0)::float AS refunds
        FROM pn op
        LEFT JOIN users u ON u.id = op.created_by
        GROUP BY u.id ORDER BY amount DESC`,
      // Debts paid back at the till count for the cashier who took the money.
      this.prisma.$queryRaw<{ userId: string | null; name: string | null; phone: string | null; count: number; amount: number }[]>`
        SELECT u.id::text AS "userId", MAX(u.username) AS name, MAX(u.phone) AS phone,
               COUNT(*)::int AS count, COALESCE(SUM(dp.amount), 0)::float AS amount
        FROM debt_payments dp
        LEFT JOIN users u ON u.id = dp.created_by
        WHERE dp.branch_id = ${branchId}::uuid AND dp.created_at >= ${p.start} AND dp.created_at < ${p.end}
        GROUP BY u.id`,
    ]);
    const rows = new Map<string, any>();
    const key = (id: string | null) => id ?? '';
    for (const c of cashiers) {
      rows.set(key(c.userId), { ...c, amount: num(c.amount), cash: num(c.cash), card: num(c.card), giftCard: num(c.giftCard), refunds: num(c.refunds), debtsRepaid: 0, debtsRepaidCount: 0 });
    }
    for (const r of repaid) {
      const row = rows.get(key(r.userId)) ?? { userId: r.userId, name: r.name, phone: r.phone, payments: 0, amount: 0, cash: 0, card: 0, giftCard: 0, refunds: 0, debtsRepaid: 0, debtsRepaidCount: 0 };
      row.debtsRepaid = num(r.amount);
      row.debtsRepaidCount = r.count;
      rows.set(key(r.userId), row);
    }
    const cashierRows = [...rows.values()]
      .map((c) => ({ ...c, received: c.amount - c.refunds + c.debtsRepaid }))
      .sort((a, b) => b.received - a.received);
    return {
      period: periodOut(p),
      currency: 'TMT',
      waiters: waiters.map((w) => ({ ...w, revenue: num(w.revenue), discounts: num(w.discounts), avgCheck: w.orders ? num(w.revenue) / w.orders : 0 })),
      cashiers: cashierRows,
    };
  }

  // ---------------------------------------------------------------- cancellations

  /** Cancelled orders, lines taken off bills, and bills written off on the house. */
  async cancellations(branchId: string, p: Period) {
    // Lines are cancelled on orders opened at most a few days before; the bound
    // keeps the scan on the (branch_id, created_at) index instead of every order.
    const opened = new Date(p.start.getTime() - 7 * 86_400_000);
    const [orders, byReason, items, writeOffs, totals] = await Promise.all([
      this.prisma.$queryRaw<{ id: string; number: number; publicNumber: number | null; type: string; total: number; createdAt: Date; cancelledAt: Date | null; reason: string | null; by: string | null }[]>`
        SELECT o.id::text AS id, o.order_number AS number, o.public_number AS "publicNumber", o.order_type::text AS type,
               o.total::float AS total, o.created_at AS "createdAt", o.cancelled_at AS "cancelledAt",
               o.cancelled_reason AS reason, COALESCE(u.username, u.phone) AS by
        FROM orders o LEFT JOIN users u ON u.id = o.cancelled_by
        WHERE o.branch_id = ${branchId}::uuid AND o.order_status = 'CANCELLED'
          AND o.created_at >= ${p.start} AND o.created_at < ${p.end}
        ORDER BY o.created_at DESC LIMIT 300`,
      this.prisma.$queryRaw<{ reason: string | null; lines: number; qty: number; amount: number }[]>`
        SELECT oi.cancel_reason::text AS reason, COUNT(*)::int AS lines, SUM(oi.quantity)::int AS qty,
               COALESCE(SUM(oi.total_price), 0)::float AS amount
        FROM order_items oi JOIN orders o ON o.id = oi.order_id
        WHERE o.branch_id = ${branchId}::uuid AND o.created_at >= ${opened} AND o.created_at < ${p.end}
          AND oi.cancelled_at IS NOT NULL AND NOT oi.charge_guest
          AND oi.cancelled_at >= ${p.start} AND oi.cancelled_at < ${p.end}
        GROUP BY 1 ORDER BY amount DESC`,
      this.prisma.$queryRaw<{ id: string; orderNumber: number; publicNumber: number | null; name: string; nameRu: string | null; nameTm: string | null; qty: number; amount: number; reason: string | null; note: string | null; at: Date; by: string | null }[]>`
        SELECT oi.id::text AS id, o.order_number AS "orderNumber", o.public_number AS "publicNumber",
               oi.name_snapshot AS name, oi.name_ru_snapshot AS "nameRu", oi.name_tm_snapshot AS "nameTm",
               oi.quantity AS qty, oi.total_price::float AS amount, oi.cancel_reason::text AS reason,
               oi.cancel_note AS note, oi.cancelled_at AS at, COALESCE(u.username, u.phone) AS by
        FROM order_items oi JOIN orders o ON o.id = oi.order_id LEFT JOIN users u ON u.id = oi.cancelled_by
        WHERE o.branch_id = ${branchId}::uuid AND o.created_at >= ${opened} AND o.created_at < ${p.end}
          AND oi.cancelled_at IS NOT NULL AND NOT oi.charge_guest
          AND oi.cancelled_at >= ${p.start} AND oi.cancelled_at < ${p.end}
        ORDER BY oi.cancelled_at DESC LIMIT 300`,
      this.prisma.$queryRaw<{ id: string; number: number; publicNumber: number | null; total: number; amount: number; reason: string | null; at: Date | null; by: string | null }[]>`
        SELECT o.id::text AS id, o.order_number AS number, o.public_number AS "publicNumber", o.total::float AS total,
               o.write_off_amount::float AS amount, o.write_off_reason AS reason, o.write_off_at AS at,
               COALESCE(u.username, u.phone) AS by
        FROM orders o LEFT JOIN users u ON u.id = o.write_off_by
        WHERE o.branch_id = ${branchId}::uuid AND o.write_off_amount > 0
          AND o.created_at >= ${p.start} AND o.created_at < ${p.end}
        ORDER BY o.created_at DESC LIMIT 300`,
      // The lists stop at 300 rows; the totals are counted, not added up from them.
      this.prisma.$queryRaw<{ orders: number; ordersAmount: number; writeOffs: number; writeOffsAmount: number }[]>`
        SELECT COUNT(*) FILTER (WHERE order_status = 'CANCELLED')::int AS orders,
               COALESCE(SUM(total) FILTER (WHERE order_status = 'CANCELLED'), 0)::float AS "ordersAmount",
               COUNT(*) FILTER (WHERE write_off_amount > 0)::int AS "writeOffs",
               COALESCE(SUM(write_off_amount) FILTER (WHERE write_off_amount > 0), 0)::float AS "writeOffsAmount"
        FROM orders
        WHERE branch_id = ${branchId}::uuid AND created_at >= ${p.start} AND created_at < ${p.end}`,
    ]);
    const t = totals[0];
    return {
      period: periodOut(p),
      currency: 'TMT',
      totals: {
        orders: t?.orders ?? 0,
        ordersAmount: num(t?.ordersAmount),
        lines: byReason.reduce((s, r) => s + r.lines, 0),
        linesAmount: byReason.reduce((s, r) => s + num(r.amount), 0),
        writeOffs: t?.writeOffs ?? 0,
        writeOffsAmount: num(t?.writeOffsAmount),
      },
      orders,
      itemReasons: byReason,
      items,
      writeOffs,
    };
  }

  // ---------------------------------------------------------------- journal

  /**
   * «Журнал действий»: кто открыл, принял оплату, закрыл, отменил — с кассы
   * (строки приходят синком с бокса) и из облака (кабинет, гость). С `orderId`
   * — вся история одного заказа, без периода.
   */
  async events(
    branchId: string,
    p: Period,
    f: { userId?: string; action?: string; orderNumber?: number; orderId?: string; limit?: number },
  ) {
    const where: Prisma.OrderEventWhereInput = { branchId };
    if (f.orderId) where.orderId = f.orderId;
    else where.occurredAt = { gte: p.start, lt: p.end };
    if (f.userId) where.actorUserId = f.userId;
    if (f.action) where.action = { startsWith: f.action };
    if (f.orderNumber) where.orderNumber = f.orderNumber;
    const take = Math.min(Math.max(f.limit ?? 500, 1), 2000);
    const [rows, actors] = await Promise.all([
      this.prisma.orderEvent.findMany({ where, orderBy: { occurredAt: 'desc' }, take }),
      // Кто вообще есть в журнале за период — для фильтра «Сотрудник».
      f.orderId
        ? Promise.resolve([] as { actorUserId: string | null; actorName: string | null }[])
        : this.prisma.orderEvent.groupBy({
            by: ['actorUserId', 'actorName'],
            where: { branchId, occurredAt: { gte: p.start, lt: p.end }, actorUserId: { not: null } },
          }),
    ]);
    return {
      period: periodOut(p),
      truncated: rows.length === take,
      staff: actors
        .filter((a) => a.actorUserId)
        .map((a) => ({ id: a.actorUserId as string, name: a.actorName ?? '' }))
        .sort((a, b) => a.name.localeCompare(b.name)),
      events: rows.map((r) => ({
        id: r.id,
        at: r.occurredAt,
        orderId: r.orderId,
        orderNumber: r.orderNumber,
        action: r.action,
        actorUserId: r.actorUserId,
        actorName: r.actorName,
        actorRole: r.actorRole,
        device: r.device,
        amount: r.amount == null ? null : Number(r.amount),
        details: r.details,
      })),
    };
  }
}

/** The period for a zone; pure, so the date rules are tested without a database. */
export function periodOf(tz: string, from?: string, to?: string, now = new Date()): Period {
  if ((from && !realDate(from)) || (to && !realDate(to))) throw new BadRequestException('Dates are YYYY-MM-DD');
  const toD = to || ymdIn(tz, now);
  const fromD = from || addDays(toD, -6);
  if (fromD > toD) throw new BadRequestException('The period starts after it ends');
  const days = Math.round((Date.parse(`${toD}T00:00:00Z`) - Date.parse(`${fromD}T00:00:00Z`)) / 86_400_000) + 1;
  if (days > MAX_DAYS) throw new BadRequestException(`A report covers at most ${MAX_DAYS} days`);
  const start = midnight(tz, fromD);
  const end = midnight(tz, addDays(toD, 1));
  const prevStart = midnight(tz, addDays(fromD, -days));
  return { tz, from: fromD, to: toD, start, end, prevStart, days };
}

/** YYYY-MM-DD and a day the calendar has: 2026-02-30 passes the pattern but not this. */
const realDate = (ymd: string) => {
  if (!DATE.test(ymd)) return false;
  const d = new Date(`${ymd}T12:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === ymd;
};

const periodOut = (p: Period) => ({ from: p.from, to: p.to, days: p.days, timezone: p.tz });

function ymdIn(tz: string, at: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
}

function addDays(ymd: string, n: number): string {
  const d = new Date(`${ymd}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** 00:00 of that calendar date in the zone. Noon UTC is the same date anywhere within ±12 h. */
function midnight(tz: string, ymd: string): Date {
  return startOfDayIn(tz, new Date(`${ymd}T12:00:00Z`), 0);
}

import { BadRequestException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { staffRolesByUser } from '../../common/staff-roles';
import { PrismaService } from '../../common/prisma/prisma.service';

import { startOfDayIn, zoneOffsetMs } from './zoned-day';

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
export type Period = {
  tz: string;
  from: string;
  to: string;
  start: Date;
  end: Date;
  prevStart: Date;
  days: number;
  /** The hours of the day the report keeps; null — whole days. */
  hours?: HourWindow | null;
  /**
   * When the branch's working day ends, minutes after midnight (branches.
   * day_start_minutes; 0 — at midnight). With 300 a day runs 05:00 → 05:00,
   * so a bill closed at 00:30 stays on the evening it belongs to. Applies to
   * whole days; an hour window says its own hours.
   */
  dayStart?: number;
  /**
   * «По сменам»: the report covers these shifts instead of dates. Orders count
   * in the shift they belong to (`orders.shift_id`, or the shift a payment for
   * an order without one was taken in), payments in the shift they were taken
   * in, refunds in the shift whose drawer they left. `start`/`end` are the
   * first opening and the last closing (now, for an open one).
   */
  shifts?: ShiftRef[] | null;
};

/** A shift a report covers. */
export type ShiftRef = { id: string; openedAt: Date; closedAt: Date | null };

/**
 * Hours on top of the dates (Rasul, 8 Dec 2026: «фильтр по дате и времени»).
 * Optional query params `timeFrom` / `timeTo` (HH:MM, the branch's clock;
 * `timeTo` may be 24:00) and `timeMode`:
 *  - `daily` (default): on every day of the period, only what happened
 *    between the two times. 18:00–23:00 is the evenings; 22:00–03:00 runs
 *    past midnight, and the small hours count on the evening they belong to.
 *  - `span`: one stretch, from `timeFrom` on the first day to `timeTo` on the
 *    last (00:00 as the end means the end of that day).
 * Old clients send neither and get whole days, as before.
 */
export type TimeQuery = { timeFrom?: string; timeTo?: string; timeMode?: string; shiftIds?: string };
export type HourWindow = { from: string; to: string; mode: 'daily' | 'span'; fromMin: number; toMin: number };

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const MAX_DAYS = 366;
/** At most this many shifts in one report «по сменам». */
export const MAX_SHIFTS = 62;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** An order line the guest is not paying for: taken off the bill, not charged. */
const LINE_LIVE = Prisma.sql`(oi.cancelled_at IS NULL OR oi.charge_guest)`;

const num = (v: unknown) => Number(v ?? 0) || 0;

/**
 * Whose an order's delivery fee is (12 Dec 2026): true — the cafe's (it pays
 * its couriers a wage), false — the courier's. The order decides
 * (`orders.delivery_fee_to_cafe`, a snapshot of the branch setting taken when
 * the delivery is made, the cashier may switch it); NULL — an order from
 * before that, or not a delivery — falls back to the branch
 * (`branches.delivery_fee_to_cafe`), then to false.
 *
 * `o` is how the outer query names the orders table. Both tables have a
 * `delivery_fee_to_cafe` column, so every reference here is qualified. The
 * branch is a primary-key lookup, read only when the order says nothing.
 */
export const orderFeeToCafe = (o: string) => {
  const t = Prisma.raw(o);
  return Prisma.sql`COALESCE(${t}.delivery_fee_to_cafe, (SELECT fb.delivery_fee_to_cafe FROM branches fb WHERE fb.id = ${t}.branch_id), false)`;
};

/**
 * What an order earns the cafe: its total without the delivery fee. Couriers
 * keep the delivery fee (Rasul, 8 Dec 2026), so it is not the cafe's revenue;
 * «Отчёты → Доставка» shows it on its own. An order whose fee goes to the
 * cafe (`orderFeeToCafe`) earns the whole total.
 *
 * NET_TOTAL names its columns `orders.…`: use it where the orders table is in
 * FROM under its own name (no alias); NET_TOTAL_O where it is aliased `o`.
 * Копия облака: apps/gateway/src/modules/cafe/sales-reports.service.ts — то же правило.
 */
export const NET_TOTAL = Prisma.sql`(orders.total - CASE WHEN ${orderFeeToCafe('orders')} THEN 0 ELSE COALESCE(orders.delivery_fee, 0) END)`;
export const NET_TOTAL_O = Prisma.sql`(o.total - CASE WHEN ${orderFeeToCafe('o')} THEN 0 ELSE COALESCE(o.delivery_fee, 0) END)`;

/**
 * The till's payments in [from, to) as `pw`, each with `net`: the amount
 * less the part of it that was the delivery fee — money the courier keeps,
 * not money in the till. An order's fee comes off its latest payment, and
 * only as much of it as was really paid (a courier who hands over the order
 * price alone paid no fee through the till). An order whose fee goes to the
 * cafe (`orderFeeToCafe`) has nothing taken off: net = amount.
 */
export function tillPayments(branchId: string, from: Date, to: Date, p?: Period) {
  return paymentsNetOfFee(Prisma.sql`
      SELECT op.* FROM order_payments op
      WHERE op.branch_id = ${branchId}::uuid
        AND (op.status = 'CAPTURED' OR op.refund_of IS NOT NULL)
        AND ${p?.shifts ? paymentInShifts(p.shifts) : Prisma.sql`COALESCE(op.captured_at, op.created_at) >= ${from} AND COALESCE(op.captured_at, op.created_at) < ${to}
        ${p ? inHours(p, Prisma.sql`COALESCE(op.captured_at, op.created_at)`) : Prisma.empty}`}`);
}

/**
 * The CTEs `pw` (the payments `select` picks), `paid`, `fee` and `pn` (`pw`
 * with `net` and `fee_cut`, the delivery fee taken off it). One rule for
 * «Отчёты», «Прибыль» and the shift drawer (shift-cash.service.ts,
 * shift-drawer.service.ts), so the till and the cabinet show the same money:
 * an order's fee comes off its latest captured payment, at most what was paid
 * over the food — and not at all when the order's fee goes to the cafe
 * (order, else branch, else false).
 */
export function paymentsNetOfFee(select: Prisma.Sql) {
  return Prisma.sql`
    pw AS (${select}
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
      JOIN branches b ON b.id = o.branch_id
      WHERE o.delivery_fee > 0 AND NOT COALESCE(o.delivery_fee_to_cafe, b.delivery_fee_to_cafe, false)
    ),
    pn AS (
      SELECT pw.*, pw.amount - CASE WHEN pw.id = fee.last_id THEN LEAST(fee.fee, pw.amount) ELSE 0 END AS net,
             CASE WHEN pw.id = fee.last_id THEN LEAST(fee.fee, pw.amount) ELSE 0 END AS fee_cut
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
  async period(branchId: string, from?: string, to?: string, time?: TimeQuery, now = new Date()): Promise<Period> {
    const b = await this.prisma.branch.findUnique({ where: { id: branchId }, select: { timezone: true, dayStartMinutes: true } });
    const tz = b?.timezone ?? 'Asia/Ashgabat';
    const dayStart = b?.dayStartMinutes ?? 0;
    const ids = parseShiftIds(time?.shiftIds);
    if (ids) {
      // Only this branch's shifts: an id from elsewhere is simply not found.
      const shifts = await this.prisma.shift.findMany({
        where: { branchId, id: { in: ids } },
        select: { id: true, openedAt: true, closedAt: true },
        orderBy: { openedAt: 'asc' },
      });
      if (!shifts.length) throw new BadRequestException('No such shifts in this branch');
      return shiftPeriod(tz, shifts, dayStart, now);
    }
    return periodOf(tz, from, to, now, time, dayStart);
  }

  // ---------------------------------------------------------------- sales

  async sales(branchId: string, p: Period) {
    const { tz, start, prevStart } = p;
    const inP = orderIn(p);
    const inO = orderIn(p, 'o');
    const [cur, prev, byDay, byHour, byWeekday, channels, payments, plannedPay, cancelled, tabs, byShift, stations, services, tableTime] = await Promise.all([
      this.totals(branchId, inP),
      // «По сменам» has no «previous period» to compare with.
      p.shifts ? Promise.resolve(null) : this.totals(branchId, timeIn(p, prevStart, start)),
      this.prisma.$queryRaw<{ date: string; revenue: number; orders: number; guests: number; discounts: number }[]>`
        SELECT to_char(d.day, 'YYYY-MM-DD') AS date,
               COALESCE(SUM(${NET_TOTAL_O}), 0)::float AS revenue,
               COUNT(o.id)::int AS orders,
               COALESCE(SUM(o.guests_count), 0)::int AS guests,
               COALESCE(SUM(o.discount_total), 0)::float AS discounts
        FROM generate_series(${p.from}::date, ${p.to}::date, '1 day') d(day)
        LEFT JOIN orders o ON o.branch_id = ${branchId}::uuid
          AND o.order_status <> 'CANCELLED'
          AND ${inO}
          AND ${localDay(p, OC)} = d.day
        GROUP BY d.day ORDER BY d.day`,
      this.prisma.$queryRaw<{ hour: number; orders: number; revenue: number }[]>`
        SELECT EXTRACT(HOUR FROM created_at AT TIME ZONE ${tz})::int AS hour,
               COUNT(*)::int AS orders, COALESCE(SUM(${NET_TOTAL}), 0)::float AS revenue
        FROM orders
        WHERE branch_id = ${branchId}::uuid AND order_status <> 'CANCELLED'
          AND ${inP}
        GROUP BY 1 ORDER BY 1`,
      this.prisma.$queryRaw<{ weekday: number; orders: number; revenue: number }[]>`
        SELECT EXTRACT(ISODOW FROM ${localDay(p, C)})::int AS weekday,
               COUNT(*)::int AS orders, COALESCE(SUM(${NET_TOTAL}), 0)::float AS revenue
        FROM orders
        WHERE branch_id = ${branchId}::uuid AND order_status <> 'CANCELLED'
          AND ${inP}
        GROUP BY 1 ORDER BY 1`,
      this.prisma.$queryRaw<{ type: string; orders: number; revenue: number; guests: number }[]>`
        SELECT order_type::text AS type, COUNT(*)::int AS orders,
               COALESCE(SUM(${NET_TOTAL}), 0)::float AS revenue, COALESCE(SUM(guests_count), 0)::int AS guests
        FROM orders
        WHERE branch_id = ${branchId}::uuid AND order_status <> 'CANCELLED'
          AND ${inP}
        GROUP BY 1 ORDER BY revenue DESC`,
      // Money the till actually took, by when it was taken. A refund is its own
      // row pointing at the payment it returns.
      this.prisma.$queryRaw<{ method: string; payments: number; amount: number; refunds: number }[]>`
        WITH ${tillPayments(branchId, start, p.end, p)}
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
          AND ${inP}
        GROUP BY 1 ORDER BY revenue DESC`,
      this.prisma.$queryRaw<{ orders: number; amount: number }[]>`
        SELECT COUNT(*)::int AS orders, COALESCE(SUM(total), 0)::float AS amount
        FROM orders
        WHERE branch_id = ${branchId}::uuid AND order_status = 'CANCELLED'
          AND ${inP}`,
      // Bills put on a tab in the period, and debts paid back in it — by when
      // each happened (Rasul, 8 Dec 2026: «оплаченные и в долг»).
      this.prisma.$queryRaw<{ onTab: number; onTabOrders: number; repaid: number; repaidCount: number }[]>`
        SELECT (SELECT COALESCE(SUM(amount), 0) FROM debts dt
                 WHERE dt.branch_id = ${branchId}::uuid AND ${debtIn(p)})::float AS "onTab",
               (SELECT COUNT(*) FROM debts dt
                 WHERE dt.branch_id = ${branchId}::uuid AND ${debtIn(p)})::int AS "onTabOrders",
               (SELECT COALESCE(SUM(amount), 0) FROM debt_payments dp
                 WHERE dp.branch_id = ${branchId}::uuid AND ${debtPaymentIn(p)})::float AS repaid,
               (SELECT COUNT(*) FROM debt_payments dp
                 WHERE dp.branch_id = ${branchId}::uuid AND ${debtPaymentIn(p)})::int AS "repaidCount"`,
      // «По сменам»: the same money, shift by shift.
      p.shifts
        ? this.prisma.$queryRaw<{ shiftId: string; revenue: number; orders: number; guests: number; discounts: number }[]>`
            SELECT s.id::text AS "shiftId",
                   COALESCE(SUM(${NET_TOTAL_O}), 0)::float AS revenue,
                   COUNT(o.id)::int AS orders,
                   COALESCE(SUM(o.guests_count), 0)::int AS guests,
                   COALESCE(SUM(o.discount_total), 0)::float AS discounts
            FROM shifts s
            LEFT JOIN orders o ON o.branch_id = ${branchId}::uuid AND o.order_status <> 'CANCELLED'
              AND (o.shift_id = s.id OR (o.shift_id IS NULL AND EXISTS (
                SELECT 1 FROM order_payments sp WHERE sp.order_id = o.id AND sp.shift_id = s.id)))
            WHERE s.id = ANY(${p.shifts.map((x) => x.id)}::uuid[])
            GROUP BY s.id`
        : Promise.resolve(null),
      // Откуда выручка: какая станция сколько продала (Расул, 17 дек 2026 —
      // «сколько получено денег с бара, сколько с кухни»). Станция берётся
      // из снимка строки: блюдо могли с тех пор перевести на другую. Где
      // снимка нет — заказ старше него, — выручку считает станция блюда,
      // иначе вся прежняя выручка легла бы в «без станции».
      this.prisma.$queryRaw<{ stationId: string | null; name: string | null; lines: number; orders: number; gross: number; discount: number }[]>`
        SELECT COALESCE(oi.kitchen_station_id, d.kitchen_station_id)::text AS "stationId",
               MAX(ks.name) AS name,
               COUNT(*)::int AS lines,
               COUNT(DISTINCT oi.order_id)::int AS orders,
               COALESCE(SUM(oi.total_price), 0)::float AS gross,
               COALESCE(SUM(oi.discount_amount), 0)::float AS discount
        FROM order_items oi
        JOIN orders o ON o.id = oi.order_id
        LEFT JOIN dishes d ON d.id = oi.dish_id
        LEFT JOIN kitchen_stations ks ON ks.id = COALESCE(oi.kitchen_station_id, d.kitchen_station_id)
        WHERE o.branch_id = ${branchId}::uuid AND o.order_status <> 'CANCELLED'
          AND ${orderIn(p, 'o')}
          AND ${LINE_LIVE}
        GROUP BY 1 ORDER BY 5 DESC`,
      // Проценты и скидки — по каждой услуге отдельно, чтобы было видно, с
      // чего именно пришли деньги. Время столов сюда не попадает: каждый
      // сеанс пишется своей услугой («Время · Бильярд 4 · 6 ч 20 мин»), и
      // такой список был бы длиной в вечер. Время считается ниже, одной
      // строкой.
      this.prisma.$queryRaw<{ key: string; name: string; direction: string; orders: number; lines: number; amount: number }[]>`
        SELECT COALESCE(sc.service_charge_id::text, sc.name_snapshot) AS key,
               MAX(sc.name_snapshot) AS name,
               MAX(sc.direction::text) AS direction,
               COUNT(DISTINCT sc.order_id)::int AS orders,
               COUNT(*)::int AS lines,
               COALESCE(SUM(sc.total), 0)::float AS amount
        FROM order_service_charges sc
        JOIN orders o ON o.id = sc.order_id
        WHERE o.branch_id = ${branchId}::uuid AND o.order_status <> 'CANCELLED'
          AND ${orderIn(p, 'o')}
          AND sc.table_session_id IS NULL
        GROUP BY 1 ORDER BY 6 DESC`,
      // Время столов: одной суммой за весь период. Вычет «Гость рассчитался»
      // — это часть времени, которую гость оплатил своим счётом, а не
      // скидка, поэтому он уменьшает время, а не висит среди скидок.
      this.prisma.$queryRaw<{ orders: number; lines: number; charged: number; deducted: number }[]>`
        SELECT COUNT(DISTINCT sc.order_id)::int AS orders,
               COUNT(*) FILTER (WHERE sc.direction = 'CHARGE')::int AS lines,
               COALESCE(SUM(sc.total) FILTER (WHERE sc.direction = 'CHARGE'), 0)::float AS charged,
               COALESCE(SUM(sc.total) FILTER (WHERE sc.direction = 'DISCOUNT'), 0)::float AS deducted
        FROM order_service_charges sc
        JOIN orders o ON o.id = sc.order_id
        WHERE o.branch_id = ${branchId}::uuid AND o.order_status <> 'CANCELLED'
          AND ${orderIn(p, 'o')}
          AND sc.table_session_id IS NOT NULL`,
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
      ...(byShift ? { byShift: p.shifts!.map((sh) => ({ ...shiftOut(sh), ...(byShift.find((r) => r.shiftId === sh.id) ?? { revenue: 0, orders: 0, guests: 0, discounts: 0 }), shiftId: sh.id })) } : {}),
      byHour,
      byWeekday,
      channels,
      payments,
      plannedPayments: plannedPay,
      // «Откуда выручка»: станции, время столов, проценты и скидки — одни и
      // те же деньги, разложенные по источникам. Строка без станции (старый
      // заказ, блюдо удалили) попадает в «без станции».
      sources: {
        stations: stations.map((r) => ({
          stationId: r.stationId,
          name: r.name,
          lines: r.lines,
          orders: r.orders,
          gross: num(r.gross),
          discount: num(r.discount),
          revenue: num(r.gross) - num(r.discount),
        })),
        tableTime: {
          orders: tableTime[0]?.orders ?? 0,
          sessions: tableTime[0]?.lines ?? 0,
          charged: num(tableTime[0]?.charged),
          deducted: num(tableTime[0]?.deducted),
          amount: num(tableTime[0]?.charged) - num(tableTime[0]?.deducted),
        },
        charges: services
          .filter((r) => r.direction === 'CHARGE')
          .map((r) => ({ key: r.key, name: r.name, orders: r.orders, lines: r.lines, amount: num(r.amount) })),
        discounts: services
          .filter((r) => r.direction === 'DISCOUNT')
          .map((r) => ({ key: r.key, name: r.name, orders: r.orders, lines: r.lines, amount: num(r.amount) })),
      },
    };
  }

  private async totals(branchId: string, scope: Prisma.Sql) {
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
        AND ${scope}`;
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
      {
        key: string;
        dishId: string | null;
        kind: string;
        name: string;
        nameRu: string | null;
        nameTm: string | null;
        categoryId: string | null;
        category: string | null;
        categoryRu: string | null;
        categoryTm: string | null;
        folderId: string | null;
        folder: string | null;
        folderRu: string | null;
        folderTm: string | null;
        qty: number;
        orders: number;
        gross: number;
        discount: number;
      }[]
    >`
      SELECT COALESCE(oi.dish_id::text, oi.combo_id::text, oi.name_snapshot) AS key,
             MAX(oi.dish_id::text) AS "dishId",
             MAX(oi.item_type::text) AS kind,
             MAX(oi.name_snapshot) AS name, MAX(oi.name_ru_snapshot) AS "nameRu", MAX(oi.name_tm_snapshot) AS "nameTm",
             MAX(c.id::text) AS "categoryId",
             MAX(c.name_en) AS category, MAX(c.name_ru) AS "categoryRu", MAX(c.name_tm) AS "categoryTm",
             -- The folder the category sits in, when it sits in one. A
             -- category is a folder because others point at it, so this is
             -- simply the parent row.
             MAX(f.id::text) AS "folderId",
             MAX(f.name_en) AS folder, MAX(f.name_ru) AS "folderRu", MAX(f.name_tm) AS "folderTm",
             SUM(oi.quantity)::int AS qty,
             COUNT(DISTINCT oi.order_id)::int AS orders,
             COALESCE(SUM(oi.total_price), 0)::float AS gross,
             COALESCE(SUM(oi.discount_amount), 0)::float AS discount
      FROM order_items oi
      JOIN orders o ON o.id = oi.order_id
      LEFT JOIN dishes d ON d.id = oi.dish_id
      LEFT JOIN categories c ON c.id = d.category_id
      LEFT JOIN categories f ON f.id = c.parent_category_id
      WHERE o.branch_id = ${branchId}::uuid AND o.order_status <> 'CANCELLED'
        AND ${orderIn(p, 'o')}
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

    // By the category's id, not its name: two categories may be called the
    // same in different folders («Десерты» in one, «Десерты» in another), and
    // added together they would read as one. Dishes with no category at all
    // (a deleted one, a line kept only by its snapshot) still share the one
    // nameless row.
    const cats = new Map<
      string,
      {
        categoryId: string | null;
        category: string | null;
        categoryRu: string | null;
        categoryTm: string | null;
        folderId: string | null;
        folder: string | null;
        folderRu: string | null;
        folderTm: string | null;
        qty: number;
        revenue: number;
        dishes: number;
      }
    >();
    for (const r of withAbc) {
      const k = r.categoryId ?? r.category ?? '';
      const c = cats.get(k) ?? {
        categoryId: r.categoryId,
        category: r.category,
        categoryRu: r.categoryRu,
        categoryTm: r.categoryTm,
        folderId: r.folderId,
        folder: r.folder,
        folderRu: r.folderRu,
        folderTm: r.folderTm,
        qty: 0,
        revenue: 0,
        dishes: 0,
      };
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
        WHERE o.branch_id = ${branchId}::uuid AND ${orderIn(p, 'o')}
        GROUP BY u.id ORDER BY revenue DESC`,
      this.prisma.$queryRaw<{ userId: string | null; name: string | null; phone: string | null; payments: number; amount: number; cash: number; card: number; giftCard: number; refunds: number }[]>`
        WITH ${tillPayments(branchId, p.start, p.end, p)}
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
        WHERE dp.branch_id = ${branchId}::uuid AND ${debtPaymentIn(p)}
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
          AND ${orderIn(p, 'o')}
        ORDER BY o.created_at DESC LIMIT 300`,
      this.prisma.$queryRaw<{ reason: string | null; lines: number; qty: number; amount: number }[]>`
        SELECT oi.cancel_reason::text AS reason, COUNT(*)::int AS lines, SUM(oi.quantity)::int AS qty,
               COALESCE(SUM(oi.total_price), 0)::float AS amount
        FROM order_items oi JOIN orders o ON o.id = oi.order_id
        WHERE o.branch_id = ${branchId}::uuid AND ${lineCancelledIn(p, opened)}
          AND oi.cancelled_at IS NOT NULL AND NOT oi.charge_guest
        GROUP BY 1 ORDER BY amount DESC`,
      this.prisma.$queryRaw<{ id: string; orderNumber: number; publicNumber: number | null; name: string; nameRu: string | null; nameTm: string | null; qty: number; amount: number; reason: string | null; note: string | null; at: Date; by: string | null }[]>`
        SELECT oi.id::text AS id, o.order_number AS "orderNumber", o.public_number AS "publicNumber",
               oi.name_snapshot AS name, oi.name_ru_snapshot AS "nameRu", oi.name_tm_snapshot AS "nameTm",
               oi.quantity AS qty, oi.total_price::float AS amount, oi.cancel_reason::text AS reason,
               oi.cancel_note AS note, oi.cancelled_at AS at, COALESCE(u.username, u.phone) AS by
        FROM order_items oi JOIN orders o ON o.id = oi.order_id LEFT JOIN users u ON u.id = oi.cancelled_by
        WHERE o.branch_id = ${branchId}::uuid AND ${lineCancelledIn(p, opened)}
          AND oi.cancelled_at IS NOT NULL AND NOT oi.charge_guest
        ORDER BY oi.cancelled_at DESC LIMIT 300`,
      this.prisma.$queryRaw<{ id: string; number: number; publicNumber: number | null; total: number; amount: number; reason: string | null; at: Date | null; by: string | null }[]>`
        SELECT o.id::text AS id, o.order_number AS number, o.public_number AS "publicNumber", o.total::float AS total,
               o.write_off_amount::float AS amount, o.write_off_reason AS reason, o.write_off_at AS at,
               COALESCE(u.username, u.phone) AS by
        FROM orders o LEFT JOIN users u ON u.id = o.write_off_by
        WHERE o.branch_id = ${branchId}::uuid AND o.write_off_amount > 0
          AND ${orderIn(p, 'o')}
        ORDER BY o.created_at DESC LIMIT 300`,
      // The lists stop at 300 rows; the totals are counted, not added up from them.
      this.prisma.$queryRaw<{ orders: number; ordersAmount: number; writeOffs: number; writeOffsAmount: number }[]>`
        SELECT COUNT(*) FILTER (WHERE order_status = 'CANCELLED')::int AS orders,
               COALESCE(SUM(total) FILTER (WHERE order_status = 'CANCELLED'), 0)::float AS "ordersAmount",
               COUNT(*) FILTER (WHERE write_off_amount > 0)::int AS "writeOffs",
               COALESCE(SUM(write_off_amount) FILTER (WHERE write_off_amount > 0), 0)::float AS "writeOffsAmount"
        FROM orders
        WHERE branch_id = ${branchId}::uuid AND ${orderIn(p)}`,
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
    // Hours of each day as their own ranges: the journal is read through
    // Prisma, and a handful of ranges stay on the (branch, occurred_at) index.
    const hours = dailyRanges(p).map((r) => ({ occurredAt: { gte: r.start, lt: r.end } }));
    if (f.orderId) where.orderId = f.orderId;
    else {
      where.occurredAt = { gte: p.start, lt: p.end };
      if (hours.length) where.OR = hours;
    }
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
            where: { branchId, occurredAt: { gte: p.start, lt: p.end }, actorUserId: { not: null }, ...(hours.length ? { OR: hours } : {}) },
          }),
    ]);
    // Роли рядом с именем в фильтре («Айна · Официант») — одним запросом.
    const roles = await staffRolesByUser(this.prisma, branchId, actors.map((a) => a.actorUserId));
    return {
      period: periodOut(p),
      truncated: rows.length === take,
      staff: actors
        .filter((a) => a.actorUserId)
        .map((a) => ({ id: a.actorUserId as string, name: a.actorName ?? '', roles: roles.get(a.actorUserId as string) ?? [] }))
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
export function periodOf(tz: string, from?: string, to?: string, now = new Date(), time?: TimeQuery, dayStart = 0): Period {
  if ((from && !realDate(from)) || (to && !realDate(to))) throw new BadRequestException('Dates are YYYY-MM-DD');
  const cut = validDayStart(dayStart);
  // «Today» is the working day still running: at 01:30 with a 05:00 cut-off
  // that is yesterday's date.
  const toD = to || ymdIn(tz, new Date(now.getTime() - cut * 60_000));
  const fromD = from || addDays(toD, -6);
  if (fromD > toD) throw new BadRequestException('The period starts after it ends');
  const days = Math.round((Date.parse(`${toD}T00:00:00Z`) - Date.parse(`${fromD}T00:00:00Z`)) / 86_400_000) + 1;
  if (days > MAX_DAYS) throw new BadRequestException(`A report covers at most ${MAX_DAYS} days`);
  const hours = hourWindow(time);
  let start = midnight(tz, fromD);
  let end = midnight(tz, addDays(toD, 1));
  let prevStart = midnight(tz, addDays(fromD, -days));
  if (hours?.mode === 'daily') {
    // From the first evening's start to the last evening's end — the next
    // morning when the window runs past midnight. The hours in between are
    // cut by `inHours`, after this range has picked the rows off the index.
    const overnight = hours.toMin <= hours.fromMin;
    start = wallAt(tz, fromD, hours.fromMin);
    end = wallAt(tz, overnight ? addDays(toD, 1) : toD, hours.toMin);
    prevStart = wallAt(tz, addDays(fromD, -days), hours.fromMin);
  } else if (hours?.mode === 'span') {
    start = wallAt(tz, fromD, hours.fromMin);
    end = wallAt(tz, toD, hours.toMin || 1440);
    if (end <= start) throw new BadRequestException('The period starts after it ends');
    prevStart = new Date(start.getTime() - (end.getTime() - start.getTime()));
  } else if (cut) {
    // Whole working days: each from the cut-off to the next day's cut-off.
    start = wallAt(tz, fromD, cut);
    end = wallAt(tz, addDays(toD, 1), cut);
    prevStart = wallAt(tz, addDays(fromD, -days), cut);
  }
  return { tz, from: fromD, to: toD, start, end, prevStart, days, hours, dayStart: hours ? 0 : cut };
}

/** branches.day_start_minutes as the reports use it: 0…720, anything else is midnight. */
export function validDayStart(v: unknown): number {
  const n = Number(v ?? 0);
  return Number.isInteger(n) && n > 0 && n <= 720 ? n : 0;
}

/** «05:00» for 300; null for midnight. */
export function dayStartLabel(min: number | null | undefined): string | null {
  const m = validDayStart(min);
  return m ? `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}` : null;
}

/** `shiftIds=a,b` from the query: null when not asked, refused when malformed. */
export function parseShiftIds(raw?: string): string[] | null {
  if (raw == null || raw === '') return null;
  const ids = [...new Set(String(raw).split(',').map((x) => x.trim()).filter(Boolean))];
  if (!ids.length) return null;
  if (ids.length > MAX_SHIFTS) throw new BadRequestException(`At most ${MAX_SHIFTS} shifts in one report`);
  if (!ids.every((x) => UUID.test(x))) throw new BadRequestException('shiftIds are uuids');
  return ids;
}

/**
 * The period of a report «по сменам»: from the first opening to the last
 * closing (now, for the shift still open). `from`/`to` are the working days
 * the shifts opened on, for the labels and «by day».
 */
export function shiftPeriod(tz: string, shifts: ShiftRef[], dayStart = 0, now = new Date()): Period {
  const cut = validDayStart(dayStart);
  const start = new Date(Math.min(...shifts.map((s) => s.openedAt.getTime())));
  const end = new Date(Math.max(...shifts.map((s) => (s.closedAt ?? now).getTime())) + 1);
  const day = (at: Date) => ymdIn(tz, new Date(at.getTime() - cut * 60_000));
  const from = day(start);
  const to = day(new Date(end.getTime() - 1));
  const days = Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1;
  return { tz, from, to, start, end, prevStart: start, days, hours: null, dayStart: cut, shifts };
}

/** A shift as the reports send it back. */
export const shiftOut = (s: ShiftRef) => ({
  id: s.id,
  openedAt: s.openedAt.toISOString(),
  closedAt: s.closedAt ? s.closedAt.toISOString() : null,
});

const ids = (shifts: ShiftRef[]) => shifts.map((s) => s.id);

/**
 * `true` when the order in `alias` belongs to the report: created in the
 * period (and its hours) — or, «по сменам», opened in one of the shifts, or
 * paid in one when it has no shift of its own (an online order the box took
 * over). An order closed at 00:30 is in the evening shift that opened it.
 */
export function orderIn(p: Period, alias = ''): Prisma.Sql {
  const a = Prisma.raw(alias ? `${alias}.` : '');
  if (p.shifts) {
    const list = ids(p.shifts);
    return Prisma.sql`(${a}shift_id = ANY(${list}::uuid[]) OR (${a}shift_id IS NULL AND EXISTS (
      SELECT 1 FROM order_payments sp WHERE sp.order_id = ${a}id AND sp.shift_id = ANY(${list}::uuid[]))))`;
  }
  return timeIn(p, p.start, p.end, alias);
}

/** `created_at` in [from, to) and the period's hours. */
export function timeIn(p: Period, from: Date, to: Date, alias = ''): Prisma.Sql {
  const col = Prisma.raw(alias ? `${alias}.created_at` : 'created_at');
  return Prisma.sql`${col} >= ${from} AND ${col} < ${to} ${inHours(p, col)}`;
}

/**
 * A till payment («pw») in the shifts: a payment in the shift it was taken in,
 * a refund in the shift whose drawer it left (by when it happened) — the rule
 * the box's drawer counts by (shift-drawer.service.ts).
 */
function paymentInShifts(shifts: ShiftRef[]): Prisma.Sql {
  const list = ids(shifts);
  return Prisma.sql`((op.refund_of IS NULL AND op.shift_id = ANY(${list}::uuid[]))
    OR (op.refund_of IS NOT NULL AND EXISTS (
      SELECT 1 FROM shifts rs WHERE rs.id = ANY(${list}::uuid[])
        AND COALESCE(op.refunded_at, op.created_at) >= rs.opened_at
        AND COALESCE(op.refunded_at, op.created_at) <= COALESCE(rs.closed_at, now()))))`;
}

/** A bill put on a tab («debts dt») in the report: by its order, «по сменам». */
function debtIn(p: Period): Prisma.Sql {
  if (p.shifts) return Prisma.sql`EXISTS (SELECT 1 FROM orders o WHERE o.id = dt.order_id AND ${orderIn(p, 'o')})`;
  return timeIn(p, p.start, p.end, 'dt');
}

/** A debt paid back («debt_payments dp») in the report: in the shift it was taken in. */
function debtPaymentIn(p: Period): Prisma.Sql {
  if (p.shifts) return Prisma.sql`dp.shift_id = ANY(${ids(p.shifts)}::uuid[])`;
  return timeIn(p, p.start, p.end, 'dp');
}

/**
 * A line taken off a bill («order_items oi» of «orders o») in the report: by
 * when it was taken off — or, «по сменам», by the order's shift. `opened`
 * keeps the time scan on the orders index.
 */
function lineCancelledIn(p: Period, opened: Date): Prisma.Sql {
  if (p.shifts) return orderIn(p, 'o');
  return Prisma.sql`o.created_at >= ${opened} AND o.created_at < ${p.end}
    AND oi.cancelled_at >= ${p.start} AND oi.cancelled_at < ${p.end} ${inHours(p, Prisma.sql`oi.cancelled_at`)}`;
}

/** The hour window asked for, or null for whole days. */
export function hourWindow(t?: TimeQuery): HourWindow | null {
  if (!t || (!t.timeFrom && !t.timeTo && !t.timeMode)) return null;
  const from = t.timeFrom || '00:00';
  const to = t.timeTo || '24:00';
  if (!HHMM.test(from) || !(HHMM.test(to) || to === '24:00')) throw new BadRequestException('Times are HH:MM');
  if (t.timeMode && t.timeMode !== 'daily' && t.timeMode !== 'span') throw new BadRequestException('timeMode is daily or span');
  const fromMin = minutes(from);
  const toMin = minutes(to);
  // Midnight to midnight is every hour there is: whole days, as without it.
  if (fromMin === 0 && (toMin === 0 || toMin === 1440)) return null;
  return { from, to, mode: t.timeMode === 'span' ? 'span' : 'daily', fromMin, toMin };
}

const minutes = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

const C = Prisma.sql`created_at`;
const OC = Prisma.sql`o.created_at`;

/**
 * `AND` the instant in `col` falls in the daily hours, by the branch's clock —
 * or nothing. It goes after the `>= start AND < end` bound, so the rows still
 * come off the (branch_id, created_at) index and only those are checked.
 */
export function inHours(p: Period, col: Prisma.Sql): Prisma.Sql {
  const w = p.hours;
  if (!w || w.mode !== 'daily' || w.fromMin === w.toMin) return Prisma.empty;
  const tod = Prisma.sql`(${col} AT TIME ZONE ${p.tz})::time`;
  return w.toMin > w.fromMin
    ? Prisma.sql`AND ${tod} >= ${w.from}::time AND ${tod} < ${w.to}::time`
    : Prisma.sql`AND (${tod} >= ${w.from}::time OR ${tod} < ${w.to}::time)`;
}

/**
 * The branch's local date `col` counts on. With daily hours past midnight
 * (22:00–03:00) the small hours belong to the evening before, so the night of
 * the 7th is one day in «by day», not two halves.
 */
export function localDay(p: Period, col: Prisma.Sql): Prisma.Sql {
  const w = p.hours;
  // Hours past midnight, or the branch's working day: the small hours count
  // on the day before.
  const shift = w ? (w.mode === 'daily' && w.toMin <= w.fromMin ? w.toMin : 0) : validDayStart(p.dayStart);
  return shift
    ? Prisma.sql`((${col} AT TIME ZONE ${p.tz}) - make_interval(mins => ${shift}::int))::date`
    : Prisma.sql`(${col} AT TIME ZONE ${p.tz})::date`;
}

/** Each day's hours as an instant range, for queries that cannot say `::time`. Empty without daily hours. */
export function dailyRanges(p: Period): { start: Date; end: Date }[] {
  const w = p.hours;
  if (!w || w.mode !== 'daily' || w.fromMin === w.toMin) return [];
  const overnight = w.toMin < w.fromMin;
  return Array.from({ length: p.days }, (_, i) => {
    const day = addDays(p.from, i);
    return { start: wallAt(p.tz, day, w.fromMin), end: wallAt(p.tz, overnight ? addDays(day, 1) : day, w.toMin) };
  });
}

/** That wall-clock minute of that date in the zone (1440 is the next midnight). */
function wallAt(tz: string, ymd: string, min: number): Date {
  const [y, m, d] = ymd.split('-').map(Number);
  const wall = Date.UTC(y, m - 1, d, 0, min);
  // Two passes, as startOfDayIn: the offset at the guess can differ from the offset at the wall time.
  let guess = wall - zoneOffsetMs(new Date(wall), tz);
  guess = wall - zoneOffsetMs(new Date(guess), tz);
  return new Date(guess);
}

/** YYYY-MM-DD and a day the calendar has: 2026-02-30 passes the pattern but not this. */
const realDate = (ymd: string) => {
  if (!DATE.test(ymd)) return false;
  const d = new Date(`${ymd}T12:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === ymd;
};

/** The period as the reports send it back; the time keys are always there (null — whole days), so a client can tell a box that knows hours. */
export const periodOut = (p: Period) => ({
  from: p.from,
  to: p.to,
  days: p.days,
  timezone: p.tz,
  timeFrom: p.hours?.from ?? null,
  timeTo: p.hours?.to ?? null,
  timeMode: p.hours?.mode ?? null,
  /** When the working day ends («05:00»), null — midnight. Old clients ignore it. */
  dayStart: dayStartLabel(p.dayStart),
  /** The shifts of a report «по сменам», else null. */
  shifts: p.shifts ? p.shifts.map(shiftOut) : null,
});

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

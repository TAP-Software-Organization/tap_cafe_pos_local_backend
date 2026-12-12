import { Injectable } from '@nestjs/common';
import dayjs from 'dayjs';
import timezonePlugin from 'dayjs/plugin/timezone';
import utcPlugin from 'dayjs/plugin/utc';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service';
import { RequestContext } from '../../common/types/request-context';
import { ZERO } from '../../common/utils/money';
import { ReportPeriod } from './dto/report-query.dto';
import { windowFor } from './report-window';
import { NET_TOTAL } from './sales-reports.service';
import { deliveryFeeToCafe } from '../settings/branch-settings';

dayjs.extend(utcPlugin);
dayjs.extend(timezonePlugin);

@Injectable()
export class ReportsService {
  constructor(private readonly prisma: PrismaService) {}

  /// Everything the summary screen shows, in one answer.
  ///
  /// One request rather than five: the screen is read at a glance and every
  /// number on it is about the same window, so they are counted together and
  /// cannot disagree with each other halfway down the page.
  async summary(ctx: RequestContext, period: ReportPeriod = 'today') {
    // Every date in this answer is the cafe's, not the server's: which day a
    // bill falls on, which hour the room filled, which weekday to staff for.
    // The column carries a default, so this is only ever a fallback for a row
    // written before it existed.
    const branch = await this.prisma.branch.findUniqueOrThrow({
      where: { id: ctx.branchId },
      select: { timezone: true, deliveryFeeToCafe: true },
    });
    const timezone = branch.timezone || 'Asia/Ashgabat';
    const feeToCafe = deliveryFeeToCafe(branch);

    const { from, to } =
      period === 'all'
        ? await this.allTime(ctx.branchId, timezone)
        : windowFor(period, timezone);
    const [money, byHour, byWeekday, topDishes, kitchen, refusals, delivery, staff] = await Promise.all([
      this.money(ctx.branchId, from, to, feeToCafe),
      this.byHour(ctx.branchId, from, to, timezone),
      this.byWeekday(ctx.branchId, from, to, timezone),
      this.topDishes(ctx.branchId, from, to),
      this.kitchen(ctx.branchId, from, to),
      this.refusals(ctx.branchId, from, to),
      this.delivery(ctx.branchId, from, to, feeToCafe),
      this.staff(ctx.branchId, from, to),
    ]);

    return {
      period,
      from: from.toISOString(),
      to: to.toISOString(),
      money,
      byHour,
      byWeekday,
      topDishes,
      kitchen: { ...kitchen, refusalsByReason: refusals },
      // Added in 1.1.8 (card «касса как кабинет»). Optional for the till: an
      // older till ignores them, a newer till shows the blocks only when they
      // came, so it still reads an older box.
      delivery,
      staff,
    };
  }

  /// The whole history: from the day the first bill was closed to now.
  ///
  /// Not from the epoch, even though the figures would come out the same. The
  /// screen prints the window it is showing, and "01.01.1970 — 30.11.2026"
  /// reads as a bug; the day the cafe opened its first bill reads as the
  /// answer. A branch that has closed nothing yet gets today, which is the
  /// truthful empty window rather than fifty years of nothing.
  private async allTime(branchId: string, timezone: string) {
    const first = await this.prisma.order.findFirst({
      where: { branchId, closedAt: { not: null } },
      orderBy: { closedAt: 'asc' },
      select: { closedAt: true },
    });
    if (!first?.closedAt) return windowFor('today', timezone);

    // Midnight of that day in the cafe's own clock, so the first day is whole.
    const from = dayjs(first.closedAt).tz(timezone).startOf('day').toDate();
    return { from, to: new Date() };
  }

  /// What the branch took, off the orders it actually closed.
  ///
  /// A live order is not money yet — it can still grow, shrink or be written
  /// off — so only CLOSED counts, and it counts on the day it was closed.
  ///
  /// Turnover is the cabinet's revenue (NET_TOTAL, 12 Dec 2026): without the
  /// delivery fee where the couriers keep it, the whole total where the fee
  /// is the cafe's — the order's own choice (orders.delivery_fee_to_cafe),
  /// else the branch's setting (`feeToCafe`).
  private async money(branchId: string, from: Date, to: Date, feeToCafe = false) {
    const closed: Prisma.OrderWhereInput = {
      branchId,
      orderStatus: 'CLOSED',
      closedAt: { gte: from, lte: to },
    };

    const [totals, couriersFees, cancelled, services, atCost, debtsIssued, debtsRepaid] = await Promise.all([
      this.prisma.order.aggregate({
        where: closed,
        _sum: { total: true, taxTotal: true, discountTotal: true, writeOffAmount: true },
        _count: { _all: true },
      }),
      // The delivery fee the couriers keep: orders whose fee is not the
      // cafe's — set so on the order, or left to a branch that leaves it to
      // them.
      this.prisma.order.aggregate({
        where: {
          AND: [
            closed,
            feeToCafe
              ? { deliveryFeeToCafe: false }
              : { OR: [{ deliveryFeeToCafe: false }, { deliveryFeeToCafe: null }] },
          ],
        },
        _sum: { deliveryFee: true },
      }),
      this.prisma.order.count({
        where: {
          branchId,
          orderStatus: 'CANCELLED',
          updatedAt: { gte: from, lte: to },
        },
      }),
      // Обслуживание переехало из колонки заказа в строки услуг, и считать
      // его теперь надо там же. Берутся только наценки: «минус 20%
      // персоналу» — это скидка, и складывать её с обслуживанием в одну
      // цифру значит занижать обе.
      this.prisma.orderServiceCharge.groupBy({
        by: ['direction'],
        where: { order: closed, atCost: false },
        _sum: { total: true },
      }),
      // «По закупочной» — отдельной цифрой: это не скидка гостю, а еда,
      // отданная по себестоимости, и владелец хочет видеть её сам по себе.
      this.prisma.orderServiceCharge.aggregate({
        where: { order: closed, atCost: true },
        _sum: { total: true },
        _count: { _all: true },
      }),
      // «В долг»: сколько записали в долг за окно и сколько вернули.
      this.prisma.debt.aggregate({
        where: { branchId, createdAt: { gte: from, lte: to } },
        _sum: { amount: true },
        _count: { _all: true },
      }),
      this.prisma.debtPayment.groupBy({
        by: ['type'],
        where: { branchId, createdAt: { gte: from, lte: to } },
        _sum: { amount: true },
      }),
    ]);
    const repaid = (type: string) =>
      debtsRepaid.find((row) => row.type === type)?._sum.amount ?? ZERO;

    const serviceSum = (direction: string) =>
      services.find((row) => row.direction === direction)?._sum.total ?? ZERO;

    const orders = totals._count._all;
    const turnover = (totals._sum.total ?? ZERO).sub(couriersFees._sum.deliveryFee ?? ZERO);

    return {
      turnover: turnover.toFixed(2),
      orders,
      // Nothing sold is not an average of nothing — it is no average at all,
      // and a screen showing "0" would read as "we served free food".
      averageCheck: orders === 0 ? null : turnover.div(orders).toFixed(2),
      // Старая колонка заказа складывается с новыми строками: в периоде,
      // который застал переезд, часть заказов посчитана по-старому, и
      // отбросить её значило бы потерять выручку за эти дни.
      serviceCharge: (totals._sum.taxTotal ?? ZERO)
        .add(serviceSum('CHARGE'))
        .toFixed(2),
      // Скидки-услуги идут к скидкам, а не против обслуживания.
      discounts: (totals._sum.discountTotal ?? ZERO)
        .add(serviceSum('DISCOUNT'))
        .toFixed(2),
      writeOff: (totals._sum.writeOffAmount ?? ZERO).toFixed(2),
      cancelledOrders: cancelled,
      atCost: {
        orders: atCost._count._all,
        discount: (atCost._sum.total ?? ZERO).toFixed(2),
      },
      debts: {
        issued: (debtsIssued._sum.amount ?? ZERO).toFixed(2),
        issuedCount: debtsIssued._count._all,
        repaidCash: repaid('CASH').toFixed(2),
        repaidCard: repaid('CARD').toFixed(2),
      },
    };
  }

  /// When the room is full, in the hours the cafe reads its evening by.
  ///
  /// `EXTRACT(HOUR FROM closed_at)` alone answers in whatever timezone the
  /// database session is set to — UTC on a stock Postgres — so a cafe in
  /// Ashgabat saw its seven o'clock rush drawn at two. The zone is named
  /// explicitly instead of being inherited from whatever the session happens
  /// to hold.
  private async byHour(branchId: string, from: Date, to: Date, timezone: string) {
    const rows = await this.prisma.$queryRaw<
      { hour: number; orders: bigint; turnover: Prisma.Decimal }[]
    >`
      SELECT EXTRACT(HOUR FROM closed_at AT TIME ZONE ${timezone})::int AS hour,
             COUNT(*)                          AS orders,
             COALESCE(SUM(${NET_TOTAL}), 0)    AS turnover
      FROM orders
      WHERE branch_id = ${branchId}::uuid
        AND order_status = 'CLOSED'
        AND closed_at BETWEEN ${from} AND ${to}
      GROUP BY 1
      ORDER BY 1
    `;
    return rows.map((r) => ({
      hour: r.hour,
      orders: Number(r.orders),
      turnover: r.turnover.toFixed(2),
    }));
  }

  /// Which days of the week carry the room. Monday is 1 and Sunday is 7, the
  /// order a week is read in here.
  ///
  /// Over a single day this says little — one day is one weekday — but over a
  /// month it answers the question the hourly chart cannot: which days are
  /// worth staffing for.
  private async byWeekday(branchId: string, from: Date, to: Date, timezone: string) {
    const rows = await this.prisma.$queryRaw<
      { weekday: number; orders: bigint; turnover: Prisma.Decimal }[]
    >`
      SELECT EXTRACT(ISODOW FROM closed_at AT TIME ZONE ${timezone})::int AS weekday,
             COUNT(*)                            AS orders,
             COALESCE(SUM(${NET_TOTAL}), 0)      AS turnover
      FROM orders
      WHERE branch_id = ${branchId}::uuid
        AND order_status = 'CLOSED'
        AND closed_at BETWEEN ${from} AND ${to}
      GROUP BY 1
      ORDER BY 1
    `;
    return rows.map((r) => ({
      weekday: r.weekday,
      orders: Number(r.orders),
      turnover: r.turnover.toFixed(2),
    }));
  }

  /// What sells. Counted off the lines of closed orders, and only the lines
  /// the guest actually paid for: a refused dish written off is not a sale.
  private async topDishes(branchId: string, from: Date, to: Date) {
    const rows = await this.prisma.$queryRaw<
      {
        name: string;
        name_ru: string | null;
        name_tm: string | null;
        quantity: bigint;
        turnover: Prisma.Decimal;
      }[]
    >`
      SELECT i.name_snapshot           AS name,
             MAX(i.name_ru_snapshot)   AS name_ru,
             MAX(i.name_tm_snapshot)   AS name_tm,
             SUM(i.quantity)           AS quantity,
             SUM(i.total_price)        AS turnover
      FROM order_items i
      JOIN orders o ON o.id = i.order_id
      WHERE o.branch_id = ${branchId}::uuid
        AND o.order_status = 'CLOSED'
        AND o.closed_at BETWEEN ${from} AND ${to}
        AND (i.cancelled_at IS NULL OR i.charge_guest)
      GROUP BY i.name_snapshot
      ORDER BY quantity DESC, turnover DESC
      LIMIT 10
    `;
    return rows.map((r) => ({
      nameSnapshot: r.name,
      nameRuSnapshot: r.name_ru,
      nameTmSnapshot: r.name_tm,
      quantity: Number(r.quantity),
      turnover: r.turnover.toFixed(2),
    }));
  }

  /// A ticket nobody closed is not a slow kitchen, it is a forgotten screen.
  /// Past this, the dish stops counting as cooking and starts counting as
  /// abandoned.
  private static readonly FORGOTTEN_AFTER_SECONDS = 2 * 60 * 60;

  /// How long the kitchen takes, measured the way the pass measures it: from
  /// the order reaching the kitchen to the dish going up. Only dishes that
  /// were actually put up on a screen can answer — a printer hears nothing
  /// back, so a paper-only kitchen reports nothing here rather than a zero.
  ///
  /// The figure is a median, and tickets left open for hours are kept out of
  /// it and counted on their own. It used to be a plain average over every
  /// dish, which made it useless on any window long enough to contain one
  /// forgotten ticket: at Mado thirteen dishes took 1 to 17 minutes, three
  /// were marked ready a day or four days later, and the screen read 787
  /// minutes. The median of the thirteen is 17. Both numbers are worth
  /// knowing — one says how fast the kitchen is, the other says how often it
  /// forgets to close a ticket — so they are two figures now, not one
  /// average pretending to be both.
  private async kitchen(branchId: string, from: Date, to: Date) {
    const rows = await this.prisma.$queryRaw<
      { cooked: bigint; forgotten: bigint; median_seconds: number | null }[]
    >`
      SELECT COUNT(*)                                     AS cooked,
             COUNT(*) FILTER (
               WHERE secs > ${ReportsService.FORGOTTEN_AFTER_SECONDS}
             )                                            AS forgotten,
             PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY secs) FILTER (
               WHERE secs >= 0
                 AND secs <= ${ReportsService.FORGOTTEN_AFTER_SECONDS}
             )                                            AS median_seconds
      FROM (
        SELECT EXTRACT(EPOCH FROM (i.kitchen_ready_at - o.sent_at))::float AS secs
        FROM order_items i
        JOIN orders o ON o.id = i.order_id
        WHERE o.branch_id = ${branchId}::uuid
          AND i.kitchen_ready_at IS NOT NULL
          AND o.sent_at IS NOT NULL
          AND i.kitchen_ready_at BETWEEN ${from} AND ${to}
      ) t
    `;
    const row = rows[0];
    const cooked = Number(row?.cooked ?? 0);
    const cookMinutes =
      row?.median_seconds == null ? null : Math.round(row.median_seconds / 60);
    return {
      cooked,
      forgotten: Number(row?.forgotten ?? 0),
      cookMinutes,
      // The name the till used before this became a median. Old builds read
      // it under the label "average time to ready", which the median answers
      // better than the average did. Drop it once every box and till on the
      // floor is past this release.
      averageMinutes: cookMinutes,
    };
  }

  /// What the kitchen would not make, and why. Counted where the refusal was
  /// raised, not where it was settled: the reason belongs to the moment the
  /// dish was turned down.
  private async refusals(branchId: string, from: Date, to: Date) {
    const rows = await this.prisma.orderItem.groupBy({
      by: ['cancelReason'],
      where: {
        order: { branchId },
        cancelRequestedAt: { gte: from, lte: to },
      },
      _count: { _all: true },
    });
    return rows
      .map((r) => ({ reason: r.cancelReason ?? 'OTHER', count: r._count._all }))
      .sort((a, b) => b.count - a.count);
  }

  /// What guests paid for delivery and what of it the couriers earned.
  ///
  /// Counted exactly as the cabinet's «Отчёты → Доставка» on the cloud
  /// (gateway `delivery-reports.service.ts`), so the till and the cabinet
  /// show the same figures for the same day: an order counts on the day it
  /// was created, a cancelled one earns nothing, an open one counts too
  /// (plenty of cafes never press «Доставлен»), and courier money comes
  /// from `deliveries` — orders that never went to a courier show under no
  /// courier at all.
  private async delivery(branchId: string, from: Date, to: Date, feeToCafe = false) {
    const [totals, cancelled, byCourier] = await Promise.all([
      this.prisma.$queryRaw<
        {
          orders: number;
          fees: number;
          free_orders: number;
          closed_orders: number;
          closed_fees: number;
          courier_fees: number;
          cash_collected: number;
          cash_handed_over: number;
        }[]
      >`
        SELECT COUNT(o.id)::int AS orders,
               COALESCE(SUM(o.delivery_fee), 0)::float AS fees,
               COUNT(*) FILTER (WHERE o.delivery_fee = 0)::int AS free_orders,
               COUNT(*) FILTER (WHERE o.order_status = 'CLOSED')::int AS closed_orders,
               COALESCE(SUM(o.delivery_fee) FILTER (WHERE o.order_status = 'CLOSED'), 0)::float AS closed_fees,
               COALESCE(SUM(dl.courier_fee), 0)::float AS courier_fees,
               COALESCE(SUM(dl.cash_collected), 0)::float AS cash_collected,
               COALESCE(SUM(dl.cash_collected) FILTER (WHERE dl.cash_handed_over_at IS NOT NULL), 0)::float AS cash_handed_over
        FROM orders o
        LEFT JOIN deliveries dl ON dl.order_id = o.id
        WHERE o.branch_id = ${branchId}::uuid AND o.order_type = 'DELIVERY'
          AND o.order_status <> 'CANCELLED'
          AND o.created_at BETWEEN ${from} AND ${to}
      `,
      this.prisma.$queryRaw<{ orders: number; fees: number }[]>`
        SELECT COUNT(*)::int AS orders, COALESCE(SUM(delivery_fee), 0)::float AS fees
        FROM orders
        WHERE branch_id = ${branchId}::uuid AND order_type = 'DELIVERY'
          AND order_status = 'CANCELLED'
          AND created_at BETWEEN ${from} AND ${to}
      `,
      this.prisma.$queryRaw<
        {
          courier_id: string | null;
          name: string | null;
          phone: string | null;
          orders: number;
          delivered: number;
          fees: number;
          courier_fees: number;
          cash_collected: number;
          cash_handed_over: number;
        }[]
      >`
        SELECT c.id::text AS courier_id, MAX(u.username) AS name, MAX(u.phone) AS phone,
               COUNT(o.id)::int AS orders,
               COUNT(*) FILTER (WHERE dl.status = 'DELIVERED')::int AS delivered,
               COALESCE(SUM(o.delivery_fee), 0)::float AS fees,
               COALESCE(SUM(dl.courier_fee), 0)::float AS courier_fees,
               COALESCE(SUM(dl.cash_collected), 0)::float AS cash_collected,
               COALESCE(SUM(dl.cash_collected) FILTER (WHERE dl.cash_handed_over_at IS NOT NULL), 0)::float AS cash_handed_over
        FROM orders o
        LEFT JOIN deliveries dl ON dl.order_id = o.id
        LEFT JOIN couriers c ON c.id = dl.courier_id
        LEFT JOIN users u ON u.id = c.user_id
        WHERE o.branch_id = ${branchId}::uuid AND o.order_type = 'DELIVERY'
          AND o.order_status <> 'CANCELLED'
          AND o.created_at BETWEEN ${from} AND ${to}
        GROUP BY c.id
        ORDER BY fees DESC
      `,
    ]);

    const t = totals[0];
    const fees = num(t?.fees);
    const orders = t?.orders ?? 0;
    const courierFees = num(t?.courier_fees);
    const cashCollected = num(t?.cash_collected);
    const cashHandedOver = num(t?.cash_handed_over);
    const closedFees = num(t?.closed_fees);
    const closedOrders = t?.closed_orders ?? 0;
    return {
      // The branch's default of whose the fees are (branches.delivery_fee_to_cafe;
      // each order may say otherwise): the till labels
      // them «ресторану» / «курьерам». Added field, 12 Dec 2026.
      deliveryFeeToCafe: feeToCafe,
      orders,
      fees: money2(fees),
      avgFee: orders ? money2(fees / orders) : null,
      freeOrders: t?.free_orders ?? 0,
      closedOrders,
      closedFees: money2(closedFees),
      openOrders: orders - closedOrders,
      openFees: money2(fees - closedFees),
      courierFees: money2(courierFees),
      cafeKeeps: money2(fees - courierFees),
      cashCollected: money2(cashCollected),
      cashHandedOver: money2(cashHandedOver),
      cashOnHand: money2(cashCollected - cashHandedOver),
      cancelledOrders: cancelled[0]?.orders ?? 0,
      cancelledFees: money2(num(cancelled[0]?.fees)),
      byCourier: byCourier.map((r) => ({
        courierId: r.courier_id,
        name: r.name,
        phone: r.phone,
        orders: r.orders,
        delivered: r.delivered,
        fees: money2(num(r.fees)),
        courierFees: money2(num(r.courier_fees)),
        cafeKeeps: money2(num(r.fees) - num(r.courier_fees)),
        cashCollected: money2(num(r.cash_collected)),
        cashHandedOver: money2(num(r.cash_handed_over)),
        cashOnHand: money2(num(r.cash_collected) - num(r.cash_handed_over)),
      })),
    };
  }

  /// Who sold and who took the money — the cabinet's «Отчёты → Персонал»
  /// (gateway `sales-reports.service.ts` → `staff`), counted the same way.
  /// An order is the waiter's who served it, else whoever opened it, on the
  /// day it was created; a payment is the cashier's who rang it up, on the
  /// moment it was captured.
  private async staff(branchId: string, from: Date, to: Date) {
    const [waiters, cashiers] = await Promise.all([
      this.prisma.$queryRaw<
        {
          user_id: string | null;
          name: string | null;
          phone: string | null;
          orders: number;
          revenue: number;
          guests: number;
          cancelled: number;
          discounts: number;
        }[]
      >`
        SELECT u.id::text AS user_id, MAX(u.username) AS name, MAX(u.phone) AS phone,
               COUNT(*) FILTER (WHERE o.order_status <> 'CANCELLED')::int AS orders,
               COALESCE(SUM(o.total) FILTER (WHERE o.order_status <> 'CANCELLED'), 0)::float AS revenue,
               COALESCE(SUM(o.guests_count) FILTER (WHERE o.order_status <> 'CANCELLED'), 0)::int AS guests,
               COUNT(*) FILTER (WHERE o.order_status = 'CANCELLED')::int AS cancelled,
               COALESCE(SUM(o.discount_total) FILTER (WHERE o.order_status <> 'CANCELLED'), 0)::float AS discounts
        FROM orders o
        LEFT JOIN users u ON u.id = COALESCE(o.served_by, o.created_by)
        WHERE o.branch_id = ${branchId}::uuid
          AND o.created_at BETWEEN ${from} AND ${to}
        GROUP BY u.id
        ORDER BY revenue DESC
      `,
      this.prisma.$queryRaw<
        {
          user_id: string | null;
          name: string | null;
          phone: string | null;
          payments: number;
          amount: number;
          cash: number;
          card: number;
          gift_card: number;
          refunds: number;
        }[]
      >`
        SELECT u.id::text AS user_id, MAX(u.username) AS name, MAX(u.phone) AS phone,
               COUNT(*) FILTER (WHERE op.refund_of IS NULL)::int AS payments,
               COALESCE(SUM(op.amount) FILTER (WHERE op.refund_of IS NULL), 0)::float AS amount,
               COALESCE(SUM(op.amount) FILTER (WHERE op.refund_of IS NULL AND op.type = 'CASH'), 0)::float AS cash,
               COALESCE(SUM(op.amount) FILTER (WHERE op.refund_of IS NULL AND op.type = 'CARD'), 0)::float AS card,
               COALESCE(SUM(op.amount) FILTER (WHERE op.refund_of IS NULL AND op.type = 'GIFT_CARD'), 0)::float AS gift_card,
               COALESCE(SUM(ABS(op.amount)) FILTER (WHERE op.refund_of IS NOT NULL), 0)::float AS refunds
        FROM order_payments op
        LEFT JOIN users u ON u.id = op.created_by
        WHERE op.branch_id = ${branchId}::uuid
          AND (op.status = 'CAPTURED' OR op.refund_of IS NOT NULL)
          AND COALESCE(op.captured_at, op.created_at) BETWEEN ${from} AND ${to}
        GROUP BY u.id
        ORDER BY amount DESC
      `,
    ]);

    return {
      waiters: waiters.map((w) => ({
        userId: w.user_id,
        name: w.name,
        phone: w.phone,
        orders: w.orders,
        revenue: money2(num(w.revenue)),
        guests: w.guests,
        cancelled: w.cancelled,
        discounts: money2(num(w.discounts)),
        avgCheck: w.orders ? money2(num(w.revenue) / w.orders) : null,
      })),
      cashiers: cashiers.map((c) => ({
        userId: c.user_id,
        name: c.name,
        phone: c.phone,
        payments: c.payments,
        amount: money2(num(c.amount)),
        cash: money2(num(c.cash)),
        card: money2(num(c.card)),
        giftCard: money2(num(c.gift_card)),
        refunds: money2(num(c.refunds)),
      })),
    };
  }
}

const num = (v: unknown) => Number(v ?? 0) || 0;

/// Money the way the rest of this answer writes it: a string, two decimals.
const money2 = (v: number) => (Math.round(v * 100) / 100).toFixed(2);

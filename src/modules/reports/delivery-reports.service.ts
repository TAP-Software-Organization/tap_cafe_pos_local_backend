import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service';

import { inHours, localDay, orderFeeToCafe, periodOut, type Period } from './sales-reports.service';

/**
 * «Отчёты → Доставка»: what guests paid for delivery and what of it the
 * couriers earned. A port of the cloud's delivery-reports.service.ts — same
 * SQL, same JSON — so the till has it offline.
 *
 * Same rules as the other reports (sales-reports.service.ts): an order counts
 * on the branch's calendar day it was created, and a cancelled order earns
 * nothing. `orders.delivery_fee` is the price the guest pays in both cases —
 * the branch tariff or the one a cashier typed over it
 * (`delivery_fee_override` only remembers that it was typed).
 *
 * An order still open counts too: plenty of cafes never press «Доставлен» at
 * the till, and leaving those out would show an evening of deliveries as
 * nothing. `closed` and `open` say how much of it was finished.
 *
 * Courier money comes from `deliveries` — only orders that went through the
 * courier flow have a row there. The rest show under «не назначен».
 *
 * `deliveryFeeToCafe` is the branch's setting (12 Dec 2026): false — the
 * couriers keep the fees (the default), true — the cafe takes them and pays
 * its couriers a wage. Each order decides for itself (a snapshot of that
 * setting, the cashier may switch it; NULL — the branch), so the totals also
 * say how much of the fees went to the cafe (`feesToCafe`) — the rest went to
 * the couriers. The fee sums themselves are the same either way.
 */
export type DeliveryTotals = {
  orders: number;
  fees: number;
  /** Of `fees`, what went to the cafe (orders whose fee is the cafe's). */
  feesToCafe: number;
  freeOrders: number;
  closedOrders: number;
  closedFees: number;
  courierFees: number;
  cashCollected: number;
  cashHandedOver: number;
};

const num = (v: unknown) => Number(v ?? 0) || 0;

@Injectable()
export class DeliveryReportsService {
  constructor(private readonly prisma: PrismaService) {}

  async delivery(branchId: string, p: Period) {
    const { start, end, prevStart } = p;
    const C = Prisma.sql`created_at`;
    const OC = Prisma.sql`o.created_at`;
    const [cur, prev, cancelled, byDay, byCourier, byFee, branch] = await Promise.all([
      this.totals(branchId, start, end, inHours(p, OC)),
      this.totals(branchId, prevStart, start, inHours(p, OC)),
      this.prisma.$queryRaw<{ orders: number; fees: number }[]>`
        SELECT COUNT(*)::int AS orders, COALESCE(SUM(delivery_fee), 0)::float AS fees
        FROM orders
        WHERE branch_id = ${branchId}::uuid AND order_type = 'DELIVERY' AND order_status = 'CANCELLED'
          AND created_at >= ${start} AND created_at < ${end} ${inHours(p, C)}`,
      this.prisma.$queryRaw<{ date: string; orders: number; fees: number; courierFees: number }[]>`
        SELECT to_char(d.day, 'YYYY-MM-DD') AS date,
               COUNT(o.id)::int AS orders,
               COALESCE(SUM(o.delivery_fee), 0)::float AS fees,
               COALESCE(SUM(dl.courier_fee), 0)::float AS "courierFees"
        FROM generate_series(${p.from}::date, ${p.to}::date, '1 day') d(day)
        LEFT JOIN orders o ON o.branch_id = ${branchId}::uuid
          AND o.order_type = 'DELIVERY' AND o.order_status <> 'CANCELLED'
          AND o.created_at >= ${start} AND o.created_at < ${end} ${inHours(p, OC)}
          AND ${localDay(p, OC)} = d.day
        LEFT JOIN deliveries dl ON dl.order_id = o.id
        GROUP BY d.day ORDER BY d.day`,
      this.prisma.$queryRaw<
        { courierId: string | null; name: string | null; phone: string | null; orders: number; delivered: number; fees: number; courierFees: number; cashCollected: number; cashHandedOver: number }[]
      >`
        SELECT c.id::text AS "courierId", MAX(u.username) AS name, MAX(u.phone) AS phone,
               COUNT(o.id)::int AS orders,
               COUNT(*) FILTER (WHERE dl.status = 'DELIVERED')::int AS delivered,
               COALESCE(SUM(o.delivery_fee), 0)::float AS fees,
               COALESCE(SUM(dl.courier_fee), 0)::float AS "courierFees",
               COALESCE(SUM(dl.cash_collected), 0)::float AS "cashCollected",
               COALESCE(SUM(dl.cash_collected) FILTER (WHERE dl.cash_handed_over_at IS NOT NULL), 0)::float AS "cashHandedOver"
        FROM orders o
        LEFT JOIN deliveries dl ON dl.order_id = o.id
        LEFT JOIN couriers c ON c.id = dl.courier_id
        LEFT JOIN users u ON u.id = c.user_id
        WHERE o.branch_id = ${branchId}::uuid AND o.order_type = 'DELIVERY' AND o.order_status <> 'CANCELLED'
          AND o.created_at >= ${start} AND o.created_at < ${end} ${inHours(p, OC)}
        GROUP BY c.id ORDER BY fees DESC`,
      // How the money splits by price: 10 m. × 40, 20 m. × 12, free × 3.
      this.prisma.$queryRaw<{ fee: number; orders: number; amount: number }[]>`
        SELECT delivery_fee::float AS fee, COUNT(*)::int AS orders, COALESCE(SUM(delivery_fee), 0)::float AS amount
        FROM orders
        WHERE branch_id = ${branchId}::uuid AND order_type = 'DELIVERY' AND order_status <> 'CANCELLED'
          AND created_at >= ${start} AND created_at < ${end} ${inHours(p, C)}
        GROUP BY delivery_fee ORDER BY delivery_fee DESC`,
      this.prisma.branch.findUnique({ where: { id: branchId }, select: { deliveryFeeToCafe: true } }),
    ]);

    return {
      period: periodOut(p),
      currency: 'TMT',
      deliveryFeeToCafe: branch?.deliveryFeeToCafe === true,
      summary: {
        ...summarize(cur),
        cancelledOrders: cancelled[0]?.orders ?? 0,
        cancelledFees: num(cancelled[0]?.fees),
      },
      previous: summarize(prev),
      byDay: byDay.map((r) => ({ ...r, fees: num(r.fees), courierFees: num(r.courierFees), cafeKeeps: num(r.fees) - num(r.courierFees) })),
      byCourier: byCourier.map((r) => ({
        ...r,
        fees: num(r.fees),
        courierFees: num(r.courierFees),
        cafeKeeps: num(r.fees) - num(r.courierFees),
        cashCollected: num(r.cashCollected),
        cashHandedOver: num(r.cashHandedOver),
        cashOnHand: num(r.cashCollected) - num(r.cashHandedOver),
      })),
      byFee: byFee.map((r) => ({ fee: num(r.fee), orders: r.orders, amount: num(r.amount) })),
    };
  }

  private async totals(branchId: string, from: Date, to: Date, h: Prisma.Sql = Prisma.empty): Promise<DeliveryTotals> {
    const [r] = await this.prisma.$queryRaw<DeliveryTotals[]>`
      SELECT COUNT(o.id)::int AS orders,
             COALESCE(SUM(o.delivery_fee), 0)::float AS fees,
             COALESCE(SUM(o.delivery_fee) FILTER (WHERE ${orderFeeToCafe('o')}), 0)::float AS "feesToCafe",
             COUNT(*) FILTER (WHERE o.delivery_fee = 0)::int AS "freeOrders",
             COUNT(*) FILTER (WHERE o.order_status = 'CLOSED')::int AS "closedOrders",
             COALESCE(SUM(o.delivery_fee) FILTER (WHERE o.order_status = 'CLOSED'), 0)::float AS "closedFees",
             COALESCE(SUM(dl.courier_fee), 0)::float AS "courierFees",
             COALESCE(SUM(dl.cash_collected), 0)::float AS "cashCollected",
             COALESCE(SUM(dl.cash_collected) FILTER (WHERE dl.cash_handed_over_at IS NOT NULL), 0)::float AS "cashHandedOver"
      FROM orders o
      LEFT JOIN deliveries dl ON dl.order_id = o.id
      WHERE o.branch_id = ${branchId}::uuid AND o.order_type = 'DELIVERY' AND o.order_status <> 'CANCELLED'
        AND o.created_at >= ${from} AND o.created_at < ${to} ${h}`;
    return {
      orders: r?.orders ?? 0,
      fees: num(r?.fees),
      feesToCafe: num(r?.feesToCafe),
      freeOrders: r?.freeOrders ?? 0,
      closedOrders: r?.closedOrders ?? 0,
      closedFees: num(r?.closedFees),
      courierFees: num(r?.courierFees),
      cashCollected: num(r?.cashCollected),
      cashHandedOver: num(r?.cashHandedOver),
    };
  }
}

/** The derived numbers, pure so they are tested without a database. */
export function summarize(t: DeliveryTotals) {
  return {
    ...t,
    avgFee: t.orders ? t.fees / t.orders : 0,
    openOrders: t.orders - t.closedOrders,
    openFees: t.fees - t.closedFees,
    cafeKeeps: t.fees - t.courierFees,
    cashOnHand: t.cashCollected - t.cashHandedOver,
  };
}

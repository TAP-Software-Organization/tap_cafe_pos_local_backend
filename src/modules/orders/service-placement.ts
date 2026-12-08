import type { Prisma } from '@prisma/client';

/**
 * Где стоит заказ — то, по чему автоуслуга решает, встать ли на него.
 *
 * До 8 дек 2026 услуга знала только столы: ничейная — на все столы, с залом —
 * на его столы, со столом — на него одного. Теперь у строки может быть и вид
 * заказа без стола (`service_charges.order_type`: TAKEAWAY | DELIVERY | STAFF),
 * и тогда зал и стол у неё не читаются.
 */
export type Placement = {
  orderType: string;
  tableId: string | null;
  hallId: string | null;
};

export type ServiceScope = {
  hallId: string | null;
  tableId: string | null;
  orderType?: string | null;
};

/** Встаёт ли эта услуга на заказ, который стоит здесь. */
export function serviceFits(s: ServiceScope, p: Placement): boolean {
  if (s.orderType) return s.orderType === p.orderType;
  if (p.orderType !== 'DINE_IN') return false;
  if (s.tableId) return s.tableId === p.tableId;
  if (s.hallId) return s.hallId === p.hallId;
  return true;
}

/**
 * То же условие запросом: какие строки справочника подходят этому месту.
 *
 * За столом — строки без вида заказа: ничейная, зала этого стола, этого
 * стола. Без стола — строки ровно этого вида.
 */
export function placementWhere(p: Placement): Prisma.ServiceChargeWhereInput {
  if (p.orderType !== 'DINE_IN') return { orderType: p.orderType };
  return {
    orderType: null,
    OR: [
      { hallId: null, tableId: null },
      ...(p.hallId ? [{ hallId: p.hallId, tableId: null }] : []),
      ...(p.tableId ? [{ tableId: p.tableId }] : []),
    ],
  };
}

/**
 * Какие автоуслуги заказа уходят, когда он переезжает из [from] в [to].
 *
 * Уходит только то, что встало само (`createdBy` пуст) и подходило старому
 * месту, но не подходит новому: 10% кабинки не едут за гостями на веранду,
 * упаковка «С собой» не остаётся на заказе, севшем за стол. Поставленное
 * кассиром руками остаётся — это его решение, а не правило места. Услуга,
 * которая подходит обоим местам, не трогается: если кассир её снял, она не
 * вернётся от одной пересадки.
 */
export function servicesLeaving<
  R extends { createdBy: string | null; serviceCharge: (ServiceScope & { isAuto: boolean }) | null },
>(rows: R[], from: Placement, to: Placement): R[] {
  return rows.filter(
    (r) =>
      r.createdBy === null &&
      r.serviceCharge !== null &&
      r.serviceCharge.isAuto &&
      serviceFits(r.serviceCharge, from) &&
      !serviceFits(r.serviceCharge, to),
  );
}

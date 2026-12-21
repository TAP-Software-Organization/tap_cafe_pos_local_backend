import { Prisma } from '@prisma/client';

/**
 * Сколько из заказа гость заплатил на самом деле, 0…1 (#172): списанное и
 * возвращённое официант не заработал, счёт на ноль не заплатил ничего.
 * Фрагмент над `orders o` с `rf.refunded` из REFUNDS_JOIN_SQL.
 *
 * Копия сервера: tap_backend_main, apps/gateway/src/modules/cafe/
 * bonus-report.service.ts. Правьте обе вместе — иначе «Мой заработок»
 * разойдётся с отчётом «Бонусы» в кабинете.
 */
export const PAID_PART_SQL = Prisma.sql`(CASE WHEN o.total > 0
  THEN LEAST(1, GREATEST(0, (o.total - COALESCE(o.write_off_amount, 0) - COALESCE(rf.refunded, 0)) / o.total))
  ELSE 0 END)`;

export const REFUNDS_JOIN_SQL = Prisma.sql`LEFT JOIN LATERAL (
  SELECT SUM(ABS(op.amount)) AS refunded FROM order_payments op
  WHERE op.order_id = o.id AND op.refund_of IS NOT NULL
) rf ON true`;

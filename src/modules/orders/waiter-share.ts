import { Prisma } from '@prisma/client';

/**
 * Что официант заработал на услугах заказа (#172). Копия сервера:
 * tap_backend_main, apps/gateway/src/modules/cafe/waiter-share.ts. Правьте обе
 * вместе — иначе «Мой заработок» разойдётся с отчётом «Бонусы» в кабинете.
 *
 * Всё — SQL над `orders o`.
 */

/**
 * Сколько из заказа гость заплатил на самом деле, 0…1. Вычитается списанное;
 * возвращённое и не оплаченное заново (передача другому курьеру — это возврат
 * и вторая оплата); и то, что ещё в долгу, — доля придёт вместе с долгом.
 */
export const PAID_PART = Prisma.sql`(CASE WHEN o.total > 0 THEN LEAST(1, GREATEST(0, (
    o.total - COALESCE(o.write_off_amount, 0)
    - LEAST(COALESCE(rf.refunded, 0), GREATEST(0, o.total - COALESCE(o.write_off_amount, 0) - o.amount_paid))
    - COALESCE(d.amount - d.repaid_amount, 0)
  ) / o.total)) ELSE 0 END)`;

/**
 * Что читает PAID_PART. Возвраты складываются один раз на филиал: индекса по
 * заказу у order_payments нет, и поиск для каждого заказа перечитывал бы всю
 * таблицу.
 */
export const paidJoins = (branchId: string) => Prisma.sql`
  LEFT JOIN (
    SELECT op.order_id, SUM(ABS(op.amount)) AS refunded FROM order_payments op
    WHERE op.branch_id = ${branchId}::uuid AND op.refund_of IS NOT NULL GROUP BY op.order_id
  ) rf ON rf.order_id = o.id
  LEFT JOIN debts d ON d.order_id = o.id`;

/** Чей заказ: кто обслужил, иначе кто открыл. */
export const ORDER_STAFF = Prisma.sql`COALESCE(o.served_by, o.created_by)`;

/**
 * Роль этого человека, когда он работал с заказом, — из журнала: кассир,
 * ставший официантом, не получает долю за свои кассовые счета. `ev.role` —
 * null, если в журнале ничего нет.
 */
export const ROLE_THEN_JOIN = Prisma.sql`LEFT JOIN LATERAL (
  SELECT e.actor_role AS role FROM order_events e
  WHERE e.order_id = o.id AND e.actor_user_id = ${ORDER_STAFF} AND e.actor_role IS NOT NULL
  ORDER BY e.occurred_at LIMIT 1
) ev ON true`;

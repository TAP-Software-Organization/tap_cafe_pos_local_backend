/**
 * «На проверке»: что админ должен посмотреть после смены (8 дек 2026).
 *
 * Касса никого не ждёт — она работает и без связи, — поэтому проверка идёт
 * после дела, а не до. Очередь не хранится отдельно: она собирается из того,
 * что уже записано в синхронизируемых таблицах (заказы, строки, услуги на
 * заказе, долги, журнал действий). Хранится один раз только отметка админа —
 * строкой журнала `review.checked` / `review.question` с ключом пункта в
 * details. Пишет её бокс (касса сама или команда из кабинета), синком она
 * уезжает в облако — так у отметки один хозяин.
 *
 * Этот файл одинаков в обоих репозиториях: таблицы те же, SQL тот же, и
 * очередь на кассе и в кабинете совпадает. Поменял здесь — поменяй там.
 */

export type ReviewKind =
  | 'DISCOUNT'
  | 'LINE_CANCEL'
  | 'ORDER_CANCEL'
  | 'WRITE_OFF'
  | 'SERVICE_WAIVED'
  | 'UNPAID_CLOSE'
  | 'REFUND'
  | 'PAYMENT_VOID';

export const REVIEW_KINDS: readonly ReviewKind[] = [
  'DISCOUNT',
  'LINE_CANCEL',
  'ORDER_CANCEL',
  'WRITE_OFF',
  'SERVICE_WAIVED',
  'UNPAID_CLOSE',
  'REFUND',
  'PAYMENT_VOID',
];

export type ReviewFilter = 'open' | 'checked' | 'question' | 'reviewed' | 'all';

export interface ReviewMark {
  status: 'CHECKED' | 'QUESTION';
  note: string | null;
  by: string | null;
  byUserId: string | null;
  at: string;
}

export interface ReviewItem {
  /** `<вид>:<id строки>` — по нему ставится и ищется отметка. */
  key: string;
  kind: ReviewKind;
  orderId: string | null;
  orderNumber: number | null;
  publicNumber: number | null;
  orderType: string | null;
  at: string;
  /** Кто сделал: имя из журнала или логин сотрудника. */
  who: string | null;
  whoUserId: string | null;
  amount: number;
  reason: string | null;
  note: string | null;
  /** Что ещё полезно показать: блюдо, услуга, «в долг», должник. */
  extra: Record<string, unknown>;
  review: ReviewMark | null;
}

export interface ReviewQuery {
  branchId: string;
  from: Date;
  to: Date;
  filter?: ReviewFilter;
  kinds?: readonly string[];
  limit?: number;
}

/** Prisma-клиент любой из двух сторон: нужен только сырой запрос. */
export interface ReviewDb {
  $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T>;
}

/** Действия журнала, которыми админ отмечает пункт. */
export const REVIEW_ACTIONS = { CHECKED: 'review.checked', QUESTION: 'review.question' } as const;

interface Row {
  key: string;
  kind: ReviewKind;
  order_id: string | null;
  order_number: number | null;
  public_number: number | null;
  order_type: string | null;
  at: Date | string;
  who: string | null;
  who_id: string | null;
  amount: unknown;
  reason: string | null;
  note: string | null;
  extra: Record<string, unknown> | null;
}

interface MarkRow {
  key: string;
  action: string;
  note: string | null;
  by: string | null;
  by_id: string | null;
  at: Date | string;
}

/** Имя сотрудника по id — логин, иначе телефон. */
const WHO = (col: string) => `(SELECT COALESCE(u.username, u.phone) FROM users u WHERE u.id = ${col})`;
const ORDER_COLS = `o.id::text AS order_id, o.order_number, o.public_number, o.order_type::text AS order_type`;

/**
 * Все источники одним UNION. $1 — филиал, $2/$3 — период, $4 — порог скидки
 * (NULL — каждая ручная скидка).
 */
export const REVIEW_SQL = `
  SELECT 'discount:' || c.id::text AS key, 'DISCOUNT' AS kind, ${ORDER_COLS},
         c.created_at AS at, ${WHO('c.created_by')} AS who, c.created_by::text AS who_id,
         ABS(c.total) AS amount, NULL::text AS reason, o.service_note AS note,
         jsonb_build_object('name', COALESCE(c.name_ru_snapshot, c.name_snapshot), 'atCost', c.at_cost) AS extra
    FROM order_service_charges c JOIN orders o ON o.id = c.order_id
   WHERE o.branch_id = $1::uuid AND c.direction = 'DISCOUNT'
     AND c.created_at >= $2::timestamptz AND c.created_at < $3::timestamptz
     AND o.order_status::text <> 'CANCELLED'
     AND ($4::numeric IS NULL OR ABS(c.total) >= $4::numeric)
  UNION ALL
  SELECT 'item:' || i.id::text, 'LINE_CANCEL', ${ORDER_COLS},
         i.cancelled_at, ${WHO('i.cancelled_by')}, i.cancelled_by::text,
         i.total_price, i.cancel_reason::text, i.cancel_note,
         jsonb_build_object('name', COALESCE(i.name_ru_snapshot, i.name_snapshot), 'qty', i.quantity,
                            'chargeGuest', i.charge_guest, 'byWaiter', i.cancel_requested_at IS NOT NULL)
    FROM order_items i JOIN orders o ON o.id = i.order_id
   WHERE o.branch_id = $1::uuid AND i.cancelled_at >= $2::timestamptz AND i.cancelled_at < $3::timestamptz
     AND (i.printed_at IS NOT NULL OR i.locked_at IS NOT NULL)
     AND o.order_status::text <> 'CANCELLED'
  UNION ALL
  SELECT 'order-cancel:' || o.id::text, 'ORDER_CANCEL', ${ORDER_COLS},
         o.cancelled_at, ${WHO('o.cancelled_by')}, o.cancelled_by::text,
         o.total, o.cancelled_reason, NULL, '{}'::jsonb
    FROM orders o
   WHERE o.branch_id = $1::uuid AND o.order_status::text = 'CANCELLED'
     AND o.cancelled_at >= $2::timestamptz AND o.cancelled_at < $3::timestamptz AND o.total > 0
  UNION ALL
  SELECT 'write-off:' || o.id::text, 'WRITE_OFF', ${ORDER_COLS},
         o.write_off_at, ${WHO('o.write_off_by')}, o.write_off_by::text,
         o.write_off_amount, o.write_off_reason, NULL,
         jsonb_build_object('total', o.total, 'paid', o.amount_paid, 'unpaid', o.amount_paid <= 0)
    FROM orders o
   WHERE o.branch_id = $1::uuid AND o.write_off_amount > 0
     AND o.write_off_at >= $2::timestamptz AND o.write_off_at < $3::timestamptz
  UNION ALL
  SELECT 'unpaid:' || o.id::text, 'UNPAID_CLOSE', ${ORDER_COLS},
         o.closed_at, ${WHO('o.closed_by')}, o.closed_by::text,
         o.total, d.note, NULL,
         jsonb_build_object('onTab', d.id IS NOT NULL, 'debtor', d.debtor_name, 'debtorKind', d.debtor_kind)
    FROM orders o LEFT JOIN debts d ON d.order_id = o.id
   WHERE o.branch_id = $1::uuid AND o.order_status::text = 'CLOSED'
     AND o.closed_at >= $2::timestamptz AND o.closed_at < $3::timestamptz
     AND o.amount_paid <= 0 AND o.total > 0 AND o.write_off_amount <= 0
  UNION ALL
  SELECT 'event:' || e.id::text,
         CASE e.action WHEN 'payment.refunded' THEN 'REFUND' WHEN 'payment.voided' THEN 'PAYMENT_VOID' ELSE 'SERVICE_WAIVED' END,
         e.order_id::text, COALESCE(o.order_number, e.order_number), o.public_number, o.order_type::text,
         e.occurred_at, e.actor_name, e.actor_user_id::text,
         COALESCE(e.amount, 0), e.details ->> 'reason', o.service_note, e.details
    FROM order_events e LEFT JOIN orders o ON o.id = e.order_id
   WHERE e.branch_id = $1::uuid AND e.occurred_at >= $2::timestamptz AND e.occurred_at < $3::timestamptz
     AND (e.action IN ('payment.refunded', 'payment.voided')
          OR (e.action = 'order.service_removed' AND COALESCE(e.details ->> 'direction', 'CHARGE') = 'CHARGE')
          OR (e.action = 'order.services_set' AND jsonb_typeof(e.details -> 'removed') = 'array'
              AND EXISTS (SELECT 1 FROM jsonb_array_elements(e.details -> 'removed') r
                           WHERE COALESCE(r ->> 'direction', 'CHARGE') = 'CHARGE')))
`;

/**
 * Последняя отметка по каждому ключу. $1 — филиал, $2 — ключи. Без границы
 * по времени: отметок мало, а часы бокса бывают сбиты (Mado, 10 Oct).
 */
export const MARKS_SQL = `
  SELECT DISTINCT ON (e.details ->> 'key')
         e.details ->> 'key' AS key, e.action, e.details ->> 'note' AS note,
         e.actor_name AS by, e.actor_user_id::text AS by_id, e.occurred_at AS at
    FROM order_events e
   WHERE e.branch_id = $1::uuid AND e.action IN ('review.checked', 'review.question')
     AND e.details ->> 'key' = ANY($2::text[])
   ORDER BY e.details ->> 'key', e.occurred_at DESC
`;

const iso = (d: Date | string) => (d instanceof Date ? d.toISOString() : new Date(d).toISOString());
const num = (v: unknown) => {
  const n = Number(typeof v === 'object' && v !== null ? String(v) : v);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
};

/** Строку источника и отметку — в пункт очереди. Чистая функция, её и тестируют. */
export function toItem(r: Row, mark?: MarkRow): ReviewItem {
  return {
    key: r.key,
    kind: r.kind,
    orderId: r.order_id,
    orderNumber: r.order_number == null ? null : Number(r.order_number),
    publicNumber: r.public_number == null ? null : Number(r.public_number),
    orderType: r.order_type,
    at: iso(r.at),
    who: r.who,
    whoUserId: r.who_id,
    amount: num(r.amount),
    reason: r.reason,
    note: r.note,
    extra: r.extra ?? {},
    review: mark
      ? {
          status: mark.action === REVIEW_ACTIONS.QUESTION ? 'QUESTION' : 'CHECKED',
          note: mark.note,
          by: mark.by,
          byUserId: mark.by_id,
          at: iso(mark.at),
        }
      : null,
  };
}

/** Пропускает ли фильтр пункт с такой отметкой. */
export function passes(filter: ReviewFilter, review: ReviewMark | null): boolean {
  switch (filter) {
    case 'open':
      return review === null;
    case 'checked':
      return review?.status === 'CHECKED';
    case 'question':
      return review?.status === 'QUESTION';
    case 'reviewed':
      return review !== null;
    default:
      return true;
  }
}

/** Порог скидки филиала: null — каждая ручная скидка. */
export async function discountThreshold(db: ReviewDb, branchId: string): Promise<number | null> {
  const rows = await db.$queryRawUnsafe<{ v: unknown }[]>(
    `SELECT review_discount_from AS v FROM branches WHERE id = $1::uuid`,
    branchId,
  );
  const v = rows[0]?.v;
  if (v == null) return null;
  const n = num(v);
  return n > 0 ? n : null;
}

/** Очередь за период: новые сверху, с последней отметкой админа. */
export async function loadReviewQueue(db: ReviewDb, q: ReviewQuery): Promise<{ items: ReviewItem[]; open: number; total: number }> {
  const threshold = await discountThreshold(db, q.branchId);
  const rows = await db.$queryRawUnsafe<Row[]>(
    `SELECT * FROM (${REVIEW_SQL}) q ORDER BY at DESC LIMIT 2000`,
    q.branchId,
    q.from.toISOString(),
    q.to.toISOString(),
    threshold,
  );
  const wanted = q.kinds?.length ? new Set(q.kinds) : null;
  const picked = wanted ? rows.filter((r) => wanted.has(r.kind)) : rows;
  const marks = picked.length
    ? await db.$queryRawUnsafe<MarkRow[]>(MARKS_SQL, q.branchId, picked.map((r) => r.key))
    : [];
  const byKey = new Map(marks.map((m) => [m.key, m]));
  const all = picked.map((r) => toItem(r, byKey.get(r.key)));
  const filter = q.filter ?? 'open';
  const items = all.filter((i) => passes(filter, i.review)).slice(0, q.limit ?? 500);
  return { items, open: all.filter((i) => i.review === null).length, total: all.length };
}

/**
 * Период по умолчанию: последние семь суток. Конец — завтра, а не «сейчас»:
 * время строк пишут часы бокса, а они бывают впереди.
 */
export function reviewPeriod(from?: string, to?: string, now = new Date()): { from: Date; to: Date } {
  const day = 24 * 3600 * 1000;
  const end = to && !Number.isNaN(Date.parse(to)) ? new Date(to) : new Date(now.getTime() + day);
  const start = from && !Number.isNaN(Date.parse(from)) ? new Date(from) : new Date(now.getTime() - 7 * day);
  return { from: start, to: end };
}

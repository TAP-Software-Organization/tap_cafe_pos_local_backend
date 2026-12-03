/**
 * Доля официанта в сервисном сборе (карточка #172).
 *
 * Ресторан задаёт в кабинете «официанту — N % от сервисного сбора»
 * (branches.waiter_service_share_percent, 0–100). Доля = сбор × N / 100 до
 * тийина, половина — вверх. Та же формула, что у сервера
 * (tap_cafe_pos_backend: apps/gateway/src/modules/cafe/waiter-bonus.ts) —
 * правьте обе стороны вместе, иначе «Мой заработок» разойдётся с отчётом
 * «Бонусы» в кабинете.
 */
export function clampSharePercent(percent: unknown): number {
  const n = Math.trunc(Number(percent));
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n >= 100 ? 100 : n;
}

/** Сбор × процент / 100, до тийина. Отрицательный или пустой сбор — 0. */
export function waiterShare(service: number, percent: unknown): number {
  const p = clampSharePercent(percent);
  const s = Number(service);
  if (!p || !Number.isFinite(s) || s <= 0) return 0;
  // toFixed снимает хвост двоичной дроби (12.345 × 100 = 1234.4999…).
  return Math.round(Number((s * p).toFixed(6))) / 100;
}

/**
 * Что официант получает с собранного сбора — то, что приложение показывает
 * как «Мой заработок» (`serviceCharge`).
 *
 * 0 % — «ресторан процент не задал» (так стоит у всякого филиала до этой
 * карточки): официант видит весь сбор, как видел всегда. Иначе — долю.
 */
export function takeHome(service: number, percent: unknown): number {
  const p = clampSharePercent(percent);
  const s = Number(service);
  if (!Number.isFinite(s) || s <= 0) return 0;
  return p ? waiterShare(s, p) : Math.round(s * 100) / 100;
}

/**
 * Сервис, который официант заработал на заказе, — одно правило с отчётом
 * «Бонусы» в кабинете (сервер: sales-reports.service.ts, bonuses):
 * - только закрытые заказы (CLOSED) — открытый счёт ещё никому не заплатил;
 * - пропорционально тому, что гость заплатил на самом деле:
 *   tax_total × (total − списано − возвращено) / total, в пределах 0…1.
 * Фрагмент SQL над `orders o` с `rf.refunded` (см. REFUNDS_JOIN).
 */
export const EARNED_SERVICE_SQL = `o.tax_total * CASE WHEN o.total > 0
  THEN LEAST(1, GREATEST(0, (o.total - o.write_off_amount - COALESCE(rf.refunded, 0)) / o.total))
  ELSE 0 END`;

export const REFUNDS_JOIN = `LEFT JOIN LATERAL (
  SELECT SUM(ABS(op.amount)) AS refunded FROM order_payments op
  WHERE op.order_id = o.id AND op.refund_of IS NOT NULL
) rf ON true`;

/**
 * Полночь календарного дня филиала, в котором лежит `now`. Бокс может стоять
 * не в зоне кафе (и стоит в UTC в контейнере) — setHours(0,0,0,0) резал бы
 * «сегодня» в 05:00 по Ашхабаду. Та же двухпроходная схема, что у сервера
 * (public/zoned-day.ts, startOfDayIn).
 */
export function startOfDayIn(timeZone: string, now: Date = new Date()): Date {
  const parts = (at: Date) => {
    const p = new Intl.DateTimeFormat('en-US', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
    }).formatToParts(at);
    const n = (t: string) => Number(p.find((x) => x.type === t)?.value ?? 0);
    return { y: n('year'), m: n('month'), d: n('day'), h: n('hour') % 24, mi: n('minute'), s: n('second') };
  };
  const offset = (at: Date) => {
    const p = parts(at);
    return Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, p.s) - Math.floor(at.getTime() / 1000) * 1000;
  };
  const p = parts(now);
  const wall = Date.UTC(p.y, p.m - 1, p.d);
  let guess = wall - offset(new Date(wall));
  guess = wall - offset(new Date(guess));
  return new Date(guess);
}

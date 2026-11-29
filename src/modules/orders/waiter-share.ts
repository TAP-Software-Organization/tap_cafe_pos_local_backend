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

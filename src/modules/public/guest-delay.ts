/**
 * «Не успеваем на N%» (карточка #170). Всякое время, что видит гость —
 * готовка блюда и заказа, доставка «от–до», ETA курьера, — умножается на
 * (1 + N/100) и округляется вверх до 5 минут. При N = 0 (или неизвестном N)
 * время возвращается как есть, без округления: всё как было до настройки.
 *
 * Только для гостя: таймеры кухни и кассы это не читают. Та же функция
 * (тот же код) на сервере — `apps/gateway/src/modules/public/guest-delay.ts`.
 */

/** Допустимые N, как у DTO обеих сторон. */
export const DELAY_PERCENT_MAX = 300;

/** N, приведённое к 0–300; мусор и null — 0. */
export function delayPercentOf(raw: unknown): number {
  const n = Math.trunc(Number(raw));
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(n, DELAY_PERCENT_MAX);
}

/** 20 мин при N = 50 → 30 мин; 7 мин при N = 10 → 10 мин; null остаётся null. */
export function guestMinutes<T extends number | null | undefined>(minutes: T, percent: unknown): T {
  const p = delayPercentOf(percent);
  if (minutes == null || p === 0 || !(minutes > 0)) return minutes;
  // Целые проценты: считаем в сотых, чтобы 20 × 1.15 не стало 23.000000000000004 → 25.
  const padded = Math.ceil((minutes * (100 + p)) / 100 - 1e-9);
  return (Math.ceil(padded / 5) * 5) as T;
}

/**
 * ETA (момент прибытия) для гостя: остаток пути от `now` растягивается так
 * же, как минуты. Прошедший или null ETA — как есть.
 */
export function guestEta(eta: Date | null | undefined, percent: unknown, now = new Date()): Date | null {
  if (!eta) return null;
  const left = Math.ceil((eta.getTime() - now.getTime()) / 60_000);
  if (delayPercentOf(percent) === 0 || left <= 0) return eta;
  return new Date(now.getTime() + guestMinutes(left, percent) * 60_000);
}

/**
 * Ответ для планшета с запасом: каждое числовое `prepMinutes` в нём (блюда,
 * блюда в разделах, блюда внутри наборов) — через `guestMinutes`. Обходит
 * только массивы и простые объекты (Decimal, Date и прочие — как есть) и
 * строит новые, не трогая исходные: одно и то же блюдо в двух разделах не
 * получит запас дважды. При N = 0 возвращает тот же объект.
 */
export function withGuestPrep<T>(value: T, percent: unknown): T {
  if (delayPercentOf(percent) === 0) return value;
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk);
    if (v === null || typeof v !== 'object' || Object.getPrototypeOf(v) !== Object.prototype) return v;
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      out[k] = k === 'prepMinutes' && typeof x === 'number' ? guestMinutes(x, percent) : walk(x);
    }
    return out;
  };
  return walk(value) as T;
}

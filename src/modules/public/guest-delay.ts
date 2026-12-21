/**
 * «Не успеваем на N%» (карточка #170). Всякое время, что видит гость —
 * готовка блюда и заказа, доставка «от–до», ETA курьера, — умножается на
 * (1 + N/100) и округляется вверх до 5 минут. При N = 0 (или неизвестном N)
 * время возвращается как есть, без округления: всё как было до настройки.
 *
 * Только для гостя: таймеры кухни и кассы это не читают. Этот
 * файл один байт в байт на сервере (`apps/gateway/src/modules/public/`) и на
 * боксе (`src/modules/public/`): правится в обоих сразу.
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
 * же, как минуты, а последние минуты (меньше 5 с запасом) — без округления
 * до 5. Прошедший или null ETA — как есть.
 */
export function guestEta(eta: Date | null | undefined, percent: unknown, now = new Date()): Date | null {
  if (!eta) return null;
  const left = Math.ceil((eta.getTime() - now.getTime()) / 60_000);
  const p = delayPercentOf(percent);
  if (p === 0 || left <= 0) return eta;
  // Последние минуты пути — без округления до 5: иначе «~5 мин» висит,
  // пока курьер подъезжает, и потом прыгает в ноль.
  const padded = Math.ceil((left * (100 + p)) / 100 - 1e-9);
  return new Date(now.getTime() + (padded < 5 ? padded : guestMinutes(left, percent)) * 60_000);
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

/**
 * Заголовок, которым касса говорит «я не гость» (#170). Касса читает тот же
 * /public/menu/catalog, что планшет, и правит по нему блюда: с запасом она
 * сохранила бы раздутое время обратно в блюдо, и оно росло бы с каждым
 * сохранением. Касса с этим заголовком получает время как есть.
 */
export const STAFF_CLIENT_HEADER = 'x-zakazet-client';
export const isStaffClient = (header: unknown): boolean =>
  typeof header === 'string' && header.trim().toLowerCase() === 'cashier';

/**
 * Касса старой сборки заголовка не шлёт и видит время с запасом. Сохраняя
 * блюдо (ради цены, скажем), она шлёт это раздутое время назад. Если пришло
 * ровно то, во что превратилось бы хранимое время, это оно и есть: блюдо
 * остаётся при своём. Новая касса шлёт заголовок, и её число берётся как есть.
 */
export function prepFromOldCashier(sent: number | null | undefined, stored: number | null, percent: unknown): number | null | undefined {
  if (sent == null || stored == null || delayPercentOf(percent) === 0) return sent;
  const padded = guestMinutes(stored, percent);
  return padded !== stored && sent === padded ? stored : sent;
}

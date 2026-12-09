/**
 * Calendar arithmetic for «Бухгалтерия», on plain `YYYY-MM-DD` / `YYYY-MM`
 * strings. Pure, so the rules are tested without a database.
 *
 * A month is stored as its first day (`period_month DATE`, day 1). Dates are
 * the cafe's calendar dates — never instants — so no time zone enters here.
 */

export const YMD = /^\d{4}-\d{2}-\d{2}$/;
export const YM = /^\d{4}-\d{2}$/;

/** A day the calendar has: 2026-02-30 passes the pattern but not this. */
export function isRealDate(ymd: string): boolean {
  if (!YMD.test(ymd)) return false;
  const d = new Date(`${ymd}T12:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === ymd;
}

export function isRealMonth(ym: string): boolean {
  return YM.test(ym) && isRealDate(`${ym}-01`);
}

/** `2026-12-28` or `2026-12` → `2026-12-01`. */
export function monthOf(ymdOrYm: string): string {
  return `${ymdOrYm.slice(0, 7)}-01`;
}

export function addMonths(month: string, n: number): string {
  const y = Number(month.slice(0, 4));
  const m = Number(month.slice(5, 7)) - 1 + n;
  const yy = y + Math.floor(m / 12);
  const mm = ((m % 12) + 12) % 12;
  return `${yy}-${String(mm + 1).padStart(2, '0')}-01`;
}

export function addDays(ymd: string, n: number): string {
  const d = new Date(`${ymd}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export function daysInMonth(month: string): number {
  const y = Number(month.slice(0, 4));
  const m = Number(month.slice(5, 7));
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/** The last day of the month `month` is in. */
export function lastDayOf(month: string): string {
  return `${month.slice(0, 7)}-${String(daysInMonth(month)).padStart(2, '0')}`;
}

/** Day `day` of the month, the 31st clamped to the month's last day. */
export function dayOfMonth(month: string, day: number): string {
  const d = Math.min(Math.max(1, Math.trunc(day)), daysInMonth(month));
  return `${month.slice(0, 7)}-${String(d).padStart(2, '0')}`;
}

/** Every month from `from` to `to`, both included (first days). */
export function monthsBetween(from: string, to: string): string[] {
  const out: string[] = [];
  for (let m = monthOf(from); m <= monthOf(to); m = addMonths(m, 1)) out.push(m);
  return out;
}

export function daysBetween(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}

/** Today's date in the zone. */
export function todayIn(tz: string, now = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

/** A `@db.Date` value as Prisma hands it back (midnight UTC) → `YYYY-MM-DD`. */
export function ymdOf(d: Date | string): string {
  return typeof d === 'string' ? d.slice(0, 10) : d.toISOString().slice(0, 10);
}

/** `YYYY-MM-DD` → the Date Prisma writes into a `@db.Date` column. */
export function dateOf(ymd: string): Date {
  return new Date(`${ymd}T00:00:00Z`);
}

/** Money as whole tetri, so a sum never drifts by a float's last bit. */
export const toCents = (v: number | string | { toString(): string }) => Math.round(Number(String(v)) * 100);
export const fromCents = (c: number) => c / 100;

/**
 * Where one expense falls in a by-day profit (decision, 8 Dec 2026):
 *
 *  - an accrual category (rent, utilities) belongs to its month as a whole,
 *    so it is spread evenly over the month's days — a day of December
 *    carries 1/31 of December's rent. Tetri left over by the division go to
 *    the first days, so the days of a month add up to the amount exactly;
 *  - anything else falls on the day it was paid, or on the first day of its
 *    month when it was paid in another month (a bill for November paid on
 *    3 December still belongs to November).
 *
 * Either way the whole amount stays inside `periodMonth`, so a by-month
 * profit and the sum of its days always agree. Returns cents per day.
 */
export function allocateToDays(e: { amountCents: number; periodMonth: string; paidOn: string; accrual: boolean }): Map<string, number> {
  const out = new Map<string, number>();
  const month = monthOf(e.periodMonth);
  if (!e.accrual) {
    const day = monthOf(e.paidOn) === month ? e.paidOn : month;
    out.set(day, e.amountCents);
    return out;
  }
  const n = daysInMonth(month);
  const sign = e.amountCents < 0 ? -1 : 1;
  const abs = Math.abs(e.amountCents);
  const base = Math.floor(abs / n);
  let rest = abs - base * n;
  for (let i = 0; i < n; i++) {
    const extra = rest > 0 ? 1 : 0;
    rest -= extra;
    out.set(dayOfMonth(month, i + 1), sign * (base + extra));
  }
  return out;
}

/**
 * The months a recurring template still owes rows for, up to `through`
 * (normally the current month): from the month after the last one generated
 * (or its start) to its end month or `through`, whichever is first.
 */
export function monthsToGenerate(
  t: { startMonth: string; endMonth: string | null; generatedThrough: string | null },
  through: string,
): string[] {
  const first = t.generatedThrough && t.generatedThrough >= t.startMonth ? addMonths(t.generatedThrough, 1) : monthOf(t.startMonth);
  const last = t.endMonth && t.endMonth < through ? monthOf(t.endMonth) : monthOf(through);
  return first <= last ? monthsBetween(first, last) : [];
}

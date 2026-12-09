/**
 * «Бухгалтерия → Зарплата» (phase 3, 8 Dec 2026) — the arithmetic, without a
 * database. Money in whole tetri (cents), dates as the cafe's calendar
 * `YYYY-MM-DD` strings.
 *
 * For one employee and one month:
 *
 *   начислено   = Σ over the rates in force in the month:
 *                   MONTHLY — amount × days it was in force ÷ days in month
 *                             (a whole month is the amount exactly);
 *                   HOURLY  — amount × hours of «Рабочее время» on the days
 *                             it was in force;
 *                   NONE    — nothing (left, moved, unpaid leave);
 *   + премии − удержания       (salary_entries BONUS / DEDUCTION);
 *   − авансы                   (cash_movements SALARY_ADVANCE of the month,
 *                              less their reversals);
 *   − выплачено                (salary_entries PAYOUT);
 *   = осталось выплатить.      Negative — paid more than earned; it is shown,
 *                              not carried to the next month.
 *
 * A rate is in force from its `effectiveFrom` to the day before the next
 * rate's. Each piece is rounded once, to the tetri.
 */
import { addDays, daysInMonth, lastDayOf, monthOf } from './months';

export const RATE_KINDS = ['MONTHLY', 'HOURLY', 'NONE'] as const;
export type RateKind = (typeof RATE_KINDS)[number];
export const ENTRY_KINDS = ['PAYOUT', 'BONUS', 'DEDUCTION'] as const;
export type EntryKind = (typeof ENTRY_KINDS)[number];

export interface Rate {
  id: string;
  kind: RateKind;
  /** Tetri: per month (MONTHLY) or per hour (HOURLY); 0 for NONE. */
  amountCents: number;
  effectiveFrom: string;
}

export interface Piece {
  rateId: string;
  kind: RateKind;
  rateCents: number;
  from: string;
  to: string;
  days: number;
  minutes: number;
  accruedCents: number;
}

/**
 * The rates in force in `month` (first day), each with the days it covers.
 * `rates` may hold any history; deleted ones are already left out.
 */
export function piecesOf(rates: Rate[], month: string): { rate: Rate; from: string; to: string }[] {
  const first = monthOf(month);
  const last = lastDayOf(first);
  const sorted = [...rates].sort((a, b) => (a.effectiveFrom < b.effectiveFrom ? -1 : a.effectiveFrom > b.effectiveFrom ? 1 : 0));
  const out: { rate: Rate; from: string; to: string }[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const r = sorted[i];
    const next = sorted[i + 1];
    const end = next ? addDays(next.effectiveFrom, -1) : last;
    const from = r.effectiveFrom > first ? r.effectiveFrom : first;
    const to = end < last ? end : last;
    if (from <= to) out.push({ rate: r, from, to });
  }
  return out;
}

const dayCount = (from: string, to: string) =>
  Math.round((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 86_400_000) + 1;

/**
 * What the rates earned in `month`. `minutesByDay` is the «Рабочее время»
 * table for this person (whole minutes per day the shift started on).
 */
export function accrue(rates: Rate[], month: string, minutesByDay: Record<string, number>): { pieces: Piece[]; accruedCents: number; minutes: number } {
  const n = daysInMonth(monthOf(month));
  const pieces: Piece[] = [];
  for (const { rate, from, to } of piecesOf(rates, month)) {
    const days = dayCount(from, to);
    let minutes = 0;
    for (const [day, m] of Object.entries(minutesByDay)) if (day >= from && day <= to) minutes += m;
    const accruedCents =
      rate.kind === 'MONTHLY'
        ? days === n
          ? rate.amountCents
          : Math.round((rate.amountCents * days) / n)
        : rate.kind === 'HOURLY'
          ? Math.round((rate.amountCents * minutes) / 60)
          : 0;
    pieces.push({ rateId: rate.id, kind: rate.kind, rateCents: rate.amountCents, from, to, days, minutes, accruedCents });
  }
  const minutes = Object.entries(minutesByDay).reduce((s, [d, m]) => (d.startsWith(month.slice(0, 7)) ? s + m : s), 0);
  return { pieces, accruedCents: pieces.reduce((s, p) => s + p.accruedCents, 0), minutes };
}

export interface Settlement {
  accruedCents: number;
  bonusCents: number;
  deductionCents: number;
  advanceCents: number;
  paidCents: number;
}

/** The figures of one row, the total last. */
export function settle(s: Settlement) {
  const dueCents = s.accruedCents + s.bonusCents - s.deductionCents;
  return { ...s, dueCents, leftCents: dueCents - s.advanceCents - s.paidCents };
}

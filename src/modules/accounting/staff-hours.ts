/**
 * Рабочее время (card #171) — the arithmetic, without a database.
 *
 * `staff_presence` rows come from two writers that never touch the same row:
 * the box writes `auto` (presence) and `manual` («Пришёл»/«Ушёл») rows, the
 * cafe admin writes `edited` rows. A correction of a box row is a new
 * `edited` row whose `replaces_id` names it; a deletion is such a row with
 * `deleted_at` set. So what counts is:
 *   - every row nobody replaced, that is not deleted;
 *   - minutes counted once per person however many rows cover them
 *     (a «Пришёл» and the presence the box saw are one hour, not two);
 *   - a box row counts for at most {@link BOX_MAX_MS}, however long the box
 *     says it lasted (a phone left signed in on the counter is not a
 *     three-day shift);
 *   - a person's overlapping stretches are merged over the whole month first,
 *     and each merged shift belongs to the calendar day, in the branch's
 *     zone, on which it started: a shift from 18:00 to 02:00 is eight hours of
 *     that evening, even when a «Пришёл» pressed after midnight overlaps it.
 */

/** How long after `started_at` an unclosed «Пришёл» stops counting (same as the box). */
export const MANUAL_MAX_MS = 16 * 60 * 60_000;

/**
 * The longest a box row (`auto` or `manual`) counts, closed or not — the same
 * 16 hours the box itself closes a stretch at. Only the admin's own `edited`
 * rows may be longer (up to the 24 hours the form allows).
 */
export const BOX_MAX_MS = MANUAL_MAX_MS;

export interface PresenceRow {
  id: string;
  userId: string;
  startedAt: Date;
  lastSeenAt: Date;
  endedAt: Date | null;
  source: string;
  replacesId: string | null;
  deletedAt: Date | null;
}

/** The rows that count: not replaced by a correction, not deleted. */
export function effectiveRows<R extends PresenceRow>(rows: R[]): R[] {
  const replaced = new Set(rows.map((r) => r.replacesId).filter(Boolean));
  return rows.filter((r) => !replaced.has(r.id) && !r.deletedAt);
}

/**
 * Where a row ends for counting. A closed row ends at `ended_at`. An open box
 * row ends at the last sign of life the box wrote (at most five minutes
 * behind, plus the sync), never at "now": a box that went offline must not keep
 * adding hours in the cloud. An open «Пришёл» runs to now. Either way a box
 * row stops counting {@link BOX_MAX_MS} after it started: a device left
 * signed in keeps the box seeing "life" for days, and that is not work.
 */
export function endOf(r: PresenceRow, now: Date): Date {
  const end = r.endedAt ?? (r.source === 'manual' ? now : r.lastSeenAt);
  if (r.source === 'edited') return end;
  const cap = new Date(r.startedAt.getTime() + BOX_MAX_MS);
  return end < cap ? end : cap;
}

/** Spans merged where they overlap or touch, in order. */
export function mergeSpans(spans: { start: Date; end: Date }[]): { start: Date; end: Date }[] {
  const sorted = spans.filter((s) => s.end > s.start).sort((a, b) => a.start.getTime() - b.start.getTime());
  const out: { start: Date; end: Date }[] = [];
  for (const s of sorted) {
    const last = out[out.length - 1];
    if (last && s.start <= last.end) {
      if (s.end > last.end) last.end = s.end;
    } else out.push({ start: s.start, end: s.end });
  }
  return out;
}

/** Minutes covered by these spans, each minute once. */
export function unionMinutes(spans: { start: Date; end: Date }[]): number {
  const sorted = spans.filter((s) => s.end > s.start).sort((a, b) => a.start.getTime() - b.start.getTime());
  let total = 0;
  let a = -1;
  let b = -1;
  for (const s of sorted) {
    const x = s.start.getTime();
    const y = s.end.getTime();
    if (x > b) {
      if (b > a) total += b - a;
      a = x;
      b = y;
    } else if (y > b) b = y;
  }
  if (b > a) total += b - a;
  return total / 60_000;
}

export function ymdIn(tz: string, at: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
}

/** Days of `YYYY-MM`, as YYYY-MM-DD. */
export function daysOf(month: string): string[] {
  const [y, m] = month.split('-').map(Number);
  const n = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return Array.from({ length: n }, (_, i) => `${month}-${String(i + 1).padStart(2, '0')}`);
}

/**
 * How far around a month rows are read so a shift crossing its edge is merged
 * whole: the longest row there is (an admin's, 24 hours).
 */
export const EDGE_MS = 24 * 60 * 60_000;

/**
 * Minutes per person per day of `month`, from rows already filtered to the
 * ones that count. A person's spans are merged first, so a minute is counted
 * once even when the rows covering it started on different days; each merged
 * shift then goes to the day it started on. Pass the rows of {@link EDGE_MS}
 * either side of the month as well: a shift that started on the 31st and
 * goes on in a «Пришёл» of the 1st belongs wholly to the 31st, and a shift of
 * the 30th continued by a row of the 1st is wholly the 30th's. Whole minutes,
 * rounded once per day (not per row), so the month total is the sum of what
 * the table shows.
 */
export function monthGrid(rows: PresenceRow[], tz: string, month: string, now: Date) {
  const days = new Set(daysOf(month));
  const spans = new Map<string, { start: Date; end: Date }[]>();
  for (const r of rows) {
    const list = spans.get(r.userId) ?? [];
    spans.set(r.userId, list);
    list.push({ start: r.startedAt, end: endOf(r, now) });
  }
  const out = new Map<string, { days: Record<string, number>; total: number }>();
  for (const [userId, list] of spans) {
    const exact = new Map<string, number>();
    for (const shift of mergeSpans(list)) {
      const day = ymdIn(tz, shift.start);
      if (!days.has(day)) continue;
      exact.set(day, (exact.get(day) ?? 0) + unionMinutes([shift]));
    }
    const d: Record<string, number> = {};
    let total = 0;
    for (const [day, minutes] of exact) {
      const m = Math.round(minutes);
      if (m <= 0) continue;
      d[day] = m;
      total += m;
    }
    // Someone whose only rows are the edge of the next or last month has no hours here.
    if (total > 0) out.set(userId, { days: d, total });
  }
  return out;
}

/**
 * The day whose total a row's minutes went into: the start day of the merged
 * shift it is part of. For most rows that is the day the row started on; a
 * «Пришёл» pressed at 00:05 inside a shift that began at 23:50 says the 10th.
 */
export function countedOn(r: PresenceRow, all: PresenceRow[], tz: string, now: Date): string {
  const mine = all.filter((x) => x.userId === r.userId).map((x) => ({ start: x.startedAt, end: endOf(x, now) }));
  const t = r.startedAt.getTime();
  const shift = mergeSpans(mine).find((s) => s.start.getTime() <= t && t <= s.end.getTime());
  return ymdIn(tz, shift ? shift.start : r.startedAt);
}

/** `YYYY-MM` and a real month. */
export function realMonth(month: string): boolean {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return false;
  const y = Number(month.slice(0, 4));
  return y >= 2020 && y <= 2100;
}

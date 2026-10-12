/**
 * Opening-hours evaluation.
 *
 * Ported verbatim from the server (apps/gateway/src/modules/public/
 * opening-hours.ts), spec and all. A cafe that is open on the guest site and
 * shut on its own till is worse than either answer alone, so the two keep one
 * implementation rather than two that agree today.
 *
 * Hours are stored per weekday as "HH:MM" strings in the branch's own
 * timezone, one or more ranges a day (A-18). A shift whose close time is not after its open time runs past
 * midnight (e.g. 18:00–02:00), so "now" may fall inside *yesterday's* shift —
 * that case is what makes this worth isolating and testing.
 */

export interface HoursRow {
  weekday: number; // 0 = Sunday
  opensAt: string; // "HH:MM"
  closesAt: string; // "HH:MM"
  isClosed: boolean;
}

/**
 * A date that doesn't follow the weekly pattern (Zakazet A-20): a holiday
 * closure or custom hours, in the branch's own calendar.
 */
export interface SpecialDay {
  date: string; // "YYYY-MM-DD"
  closed: boolean;
  opensAt?: string | null;
  closesAt?: string | null;
  note?: string | null;
}

/** Keep only well-formed entries, one per date, sorted; at most 60. */
export function sanitizeSpecialDays(raw: unknown): SpecialDay[] {
  const rows = Array.isArray(raw) ? raw : [];
  const byDate = new Map<string, SpecialDay>();
  for (const r of rows) {
    if (!r || typeof r !== 'object') continue;
    const date = String((r as any).date ?? '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`))) continue;
    const closed = (r as any).closed !== false;
    const opensAt = String((r as any).opensAt ?? '');
    const closesAt = String((r as any).closesAt ?? '');
    const note = String((r as any).note ?? '').trim().slice(0, 80) || null;
    if (!closed && (toMinutes(opensAt) === null || toMinutes(closesAt) === null || opensAt === closesAt)) continue;
    byDate.set(date, closed ? { date, closed: true, note } : { date, closed: false, opensAt, closesAt, note });
  }
  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date)).slice(0, 60);
}

/** "YYYY-MM-DD" of `date` in the zone. */
export function dateInZone(date: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}
const addDays = (ymd: string, n: number) =>
  new Date(Date.parse(`${ymd}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

export interface OpenState {
  isOpen: boolean;
  /** "HH:MM" the branch closes, when currently open. */
  closesAt: string | null;
  /** "HH:MM" the branch next opens, when currently closed (today or later). */
  opensAt: string | null;
}

function toMinutes(hhmm: string): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec((hhmm ?? '').trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  return h * 60 + min;
}

/** Minutes since midnight for `date` in the given IANA timezone. */
export function minutesInZone(date: Date, timeZone: string): { minutes: number; weekday: number } {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    weekday: 'short',
    hour12: false,
  });
  const parts = fmt.formatToParts(date);
  const hour = Number(parts.find((p) => p.type === 'hour')?.value ?? '0');
  const minute = Number(parts.find((p) => p.type === 'minute')?.value ?? '0');
  const wdName = parts.find((p) => p.type === 'weekday')?.value ?? 'Sun';
  const weekday = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(wdName);
  return { minutes: (hour % 24) * 60 + minute, weekday: weekday < 0 ? 0 : weekday };
}

/**
 * Is the branch open right now?
 *
 * With no hours configured at all we treat the branch as always open — that
 * keeps every already-migrated restaurant orderable until its owner sets hours,
 * rather than silently closing 165 cafes.
 */
export function evaluateOpen(
  rows: HoursRow[],
  now: Date,
  timeZone = 'Asia/Ashgabat',
  specialDays: SpecialDay[] = [],
): OpenState {
  const { minutes, weekday } = minutesInZone(now, timeZone);
  const today = dateInZone(now, timeZone);
  const special = new Map(specialDays.map((d) => [d.date, d]));
  const specialNear = special.has(today) || special.has(addDays(today, -1));
  if ((!rows || rows.length === 0) && !specialNear) return { isOpen: true, closesAt: null, opensAt: null };

  // A special date (A-20) replaces that weekday's rows for its own day. The
  // lookups below reach yesterday and the coming week by weekday; map each
  // back to its calendar date to find it. A day may hold several ranges (A-18,
  // e.g. 11:00–15:00 and 18:00–02:00); any one marked closed closes the day.
  const weekly = new Map<number, HoursRow[]>();
  for (const r of rows ?? []) weekly.set(r.weekday, [...(weekly.get(r.weekday) ?? []), r]);
  const dayShifts = (offset: number) => {
    const wd = (((weekday + offset) % 7) + 7) % 7;
    const s = special.get(addDays(today, offset));
    const dayRows: HoursRow[] = s
      ? [{ weekday: wd, opensAt: s.opensAt ?? '00:00', closesAt: s.closesAt ?? '00:00', isClosed: s.closed }]
      : weekly.get(wd) ?? [];
    if (dayRows.some((r) => r.isClosed)) return [];
    return dayRows
      .map((row) => {
        const open = toMinutes(row.opensAt);
        const close = toMinutes(row.closesAt);
        return open === null || close === null ? null : { row, open, close, overnight: close <= open };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null)
      .sort((a, b) => a.open - b.open);
  };

  // 1) one of today's ranges
  for (const sh of dayShifts(0)) {
    const inside = sh.overnight ? minutes >= sh.open : minutes >= sh.open && minutes < sh.close;
    if (inside) return { isOpen: true, closesAt: sh.row.closesAt, opensAt: null };
  }

  // 2) yesterday's overnight range spilling into today
  for (const sh of dayShifts(-1)) {
    if (sh.overnight && minutes < sh.close) return { isOpen: true, closesAt: sh.row.closesAt, opensAt: null };
  }

  // 3) closed — the next opening within the coming week (a lunch break counts)
  for (let i = 0; i < 8; i++) {
    for (const sh of dayShifts(i)) {
      if (i === 0 && minutes >= sh.open) continue; // already passed today
      return { isOpen: false, closesAt: null, opensAt: sh.row.opensAt };
    }
  }
  return { isOpen: false, closesAt: null, opensAt: null };
}

/**
 * Why a week of hours can't be saved (A-18), or null. Up to three ranges a
 * day, each with distinct open and close times; ranges of one day may not
 * overlap (a range past midnight runs to the end of the day for this check —
 * its after-midnight half belongs to the next day's morning); a closed day is
 * a single row.
 */
export function hoursProblem(rows: HoursRow[]): string | null {
  const byDay = new Map<number, HoursRow[]>();
  for (const r of rows) byDay.set(r.weekday, [...(byDay.get(r.weekday) ?? []), r]);
  for (const [wd, day] of byDay) {
    if (wd < 0 || wd > 6) return 'Weekday must be 0–6';
    if (day.some((r) => r.isClosed)) {
      if (day.length > 1) return 'A closed day has no time ranges';
      continue;
    }
    if (day.length > 3) return 'At most three time ranges a day';
    const spans = day.map((r) => {
      const open = toMinutes(r.opensAt);
      const close = toMinutes(r.closesAt);
      if (open === null || close === null) return null;
      return { open, end: close <= open ? 24 * 60 : close, same: open === close };
    });
    if (spans.some((x) => x === null || x.same)) return 'Each range needs different open and close times';
    const sorted = (spans as { open: number; end: number }[]).sort((a, b) => a.open - b.open);
    for (let i = 1; i < sorted.length; i++) {
      if (sorted[i].open < sorted[i - 1].end) return 'Time ranges on the same day overlap';
    }
    // A range past midnight must not run into the next day's first range.
    const next = byDay.get((wd + 1) % 7);
    const overnight = day.find((r) => toMinutes(r.closesAt)! <= toMinutes(r.opensAt)!);
    if (overnight && next && !next.some((r) => r.isClosed)) {
      const firstNext = Math.min(...next.map((r) => toMinutes(r.opensAt) ?? 24 * 60));
      if (toMinutes(overnight.closesAt)! > firstNext) return 'A range past midnight runs into the next day';
    }
  }
  return null;
}

/** Minutes before closing after which no new table booking starts. */
export const LAST_SEATING_MINUTES = 30;

/**
 * Why a table booking at `when` can't be taken, or null when it can
 * (Zakazet W-113 / A-31). The restaurant must be open at the booked time and
 * still open LAST_SEATING_MINUTES later. With no hours configured we don't
 * guess — the booking is allowed, as ordering is.
 */
export function bookingSlotProblem(
  rows: HoursRow[],
  when: Date,
  timeZone = 'Asia/Ashgabat',
  lastSeatingMinutes = LAST_SEATING_MINUTES,
  specialDays: SpecialDay[] = [],
): string | null {
  // A-20: a closed special date says so, with its reason.
  const special = specialDays.find((d) => d.date === dateInZone(when, timeZone));
  if (special?.closed) return `The restaurant is closed that day${special.note ? ` (${special.note})` : ''}`;
  if ((!rows || rows.length === 0) && !special) return null;
  const atArrival = evaluateOpen(rows, when, timeZone, specialDays);
  if (!atArrival.isOpen) {
    return atArrival.opensAt
      ? `The restaurant is closed at that time — it opens at ${atArrival.opensAt}`
      : 'The restaurant is closed at that time';
  }
  // Still open during the whole last-seating window: a 22:30 booking for a 23:00
  // close is the last one allowed, so check the window's final minute (22:59).
  if (lastSeatingMinutes <= 0) return null;
  const later = evaluateOpen(rows, new Date(when.getTime() + (lastSeatingMinutes - 1) * 60_000), timeZone, specialDays);
  if (!later.isOpen) {
    return `Last booking is ${lastSeatingMinutes} minutes before closing (${atArrival.closesAt})`;
  }
  return null;
}

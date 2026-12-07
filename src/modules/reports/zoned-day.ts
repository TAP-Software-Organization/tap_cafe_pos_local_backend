// "Today" for a branch is the branch's day, not the machine's. A copy of the
// cloud's apps/gateway/src/modules/public/zoned-day.ts, so the offline reports
// cut days exactly where the cabinet does: a box's Windows clock may sit in
// any zone, and the cafe's day is the branch's column, not the PC's setting.

const partsIn = (at: Date, timeZone: string) => {
  const p = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(at);
  const n = (t: string) => Number(p.find((x) => x.type === t)?.value ?? 0);
  return { y: n('year'), m: n('month'), d: n('day'), h: n('hour') % 24, mi: n('minute'), s: n('second') };
};

/** Milliseconds the zone is ahead of UTC at that instant (+05:00 → 18_000_000). */
export function zoneOffsetMs(at: Date, timeZone: string): number {
  const p = partsIn(at, timeZone);
  const asUtc = Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, p.s);
  return asUtc - Math.floor(at.getTime() / 1000) * 1000;
}

/**
 * The instant the branch's calendar day began, `daysBack` days before the one
 * `now` falls on. Steps back by calendar date first and only then finds that
 * date's midnight, so a range across a DST change still starts at 00:00.
 */
export function startOfDayIn(timeZone: string, now: Date = new Date(), daysBack = 0): Date {
  const p = partsIn(now, timeZone);
  const day = new Date(Date.UTC(p.y, p.m - 1, p.d - daysBack));
  const wallMidnight = day.getTime();
  // Two passes: the offset at the guess can differ from the offset at midnight.
  let guess = wallMidnight - zoneOffsetMs(new Date(wallMidnight), timeZone);
  guess = wallMidnight - zoneOffsetMs(new Date(guess), timeZone);
  return new Date(guess);
}

/**
 * The instant the branch's calendar month began, `monthsBack` months before
 * the one `now` falls on. The same two-pass trick as `startOfDayIn`, for the
 * same reason: a year of months crosses whatever the zone does in between.
 */
export function startOfMonthIn(timeZone: string, now: Date = new Date(), monthsBack = 0): Date {
  const p = partsIn(now, timeZone);
  const wallMidnight = Date.UTC(p.y, p.m - 1 - monthsBack, 1);
  let guess = wallMidnight - zoneOffsetMs(new Date(wallMidnight), timeZone);
  guess = wallMidnight - zoneOffsetMs(new Date(guess), timeZone);
  return new Date(guess);
}

/** The instant the branch's calendar year began, `yearsBack` years before. */
export function startOfYearIn(timeZone: string, now: Date = new Date(), yearsBack = 0): Date {
  const p = partsIn(now, timeZone);
  const wallMidnight = Date.UTC(p.y - yearsBack, 0, 1);
  let guess = wallMidnight - zoneOffsetMs(new Date(wallMidnight), timeZone);
  guess = wallMidnight - zoneOffsetMs(new Date(guess), timeZone);
  return new Date(guess);
}

/**
 * Рабочее время (card #171) — the rules, without a database.
 *
 * A person is "at work" while an app signed in as them talks to this box: a
 * socket that stays connected, or any request carrying their token. The box
 * is reachable only from the cafe's own network, so talking to it is the
 * closest thing to "is in the cafe" the box can see without the waiter app
 * telling it.
 *
 *   - The first sign of life opens a stretch.
 *   - Every later sign of life within {@link PRESENCE_GAP_MS} extends it.
 *   - Silence for longer than that closes it at the last sign of life — not
 *     at the moment the silence was noticed, so the 15 minutes of waiting are
 *     never paid as work.
 *   - A sign of life after a longer silence closes the old stretch and opens
 *     a new one; shorter gaps are glued into one stretch.
 *   - A stretch lasts {@link AUTO_MAX_MS} at most. A phone left signed in on
 *     the counter talks to the box all night; at 16 hours the stretch closes
 *     and no new one opens until the device has been quiet for a whole gap,
 *     so it is one long day for the admin to correct, not a three-day shift.
 *   - Only the waiter app's people count ({@link PRESENCE_ROLES}). The till
 *     and the kitchen screen stay signed in all day whoever stands at them.
 */

/**
 * Roles whose signs of life are presence. A cashier's till, an admin's
 * console and the kitchen screen are on from opening to closing whoever is
 * at them; those people press «Пришёл»/«Ушёл» if the cafe wants their hours.
 */
export const PRESENCE_ROLES: ReadonlySet<string> = new Set(['WAITER']);

/** Silence longer than this ends a stretch. */
export const PRESENCE_GAP_MS = 15 * 60_000;

/** How often the box checks for silence and for sockets still connected. */
export const PRESENCE_SWEEP_MS = 60_000;

/**
 * How stale `last_seen_at` of an open stretch may get before it is written.
 * Every write is a sync outbox entry; the close is always written exactly.
 */
export const PRESENCE_FLUSH_MS = 5 * 60_000;

/**
 * A «Пришёл» with no «Ушёл» is closed this long after it started. Someone
 * forgot to press the button; a 40-hour shift on the report is worse than a
 * 16-hour one the admin then corrects.
 */
export const MANUAL_MAX_MS = 16 * 60 * 60_000;

/** The longest one presence stretch may be; the cloud counts no more either. */
export const AUTO_MAX_MS = MANUAL_MAX_MS;

export interface OpenStretch {
  startedAt: Date;
  lastSeenAt: Date;
}

export type PresenceStep =
  /** No open stretch: open one at this moment. */
  | { kind: 'open' }
  /** Within the gap: the open stretch now lasts until this moment. */
  | { kind: 'extend' }
  /** After a longer silence: close the old one at `closeAt`, open a new one. */
  | { kind: 'restart'; closeAt: Date }
  /** Within the gap, but the stretch would pass {@link AUTO_MAX_MS}: close it at `closeAt` and open none. */
  | { kind: 'cap'; closeAt: Date }
  /** A sign of life older than what is already recorded (out of order): nothing to do. */
  | { kind: 'ignore' };

/** What a sign of life at `at` does to the person's open stretch. */
export function stepFor(open: OpenStretch | null, at: Date, gapMs = PRESENCE_GAP_MS, maxMs = AUTO_MAX_MS): PresenceStep {
  if (!open) return { kind: 'open' };
  const since = at.getTime() - open.lastSeenAt.getTime();
  if (since <= 0) return { kind: 'ignore' };
  if (since > gapMs) return { kind: 'restart', closeAt: capOf(open, open.lastSeenAt, maxMs) };
  if (at.getTime() - open.startedAt.getTime() > maxMs) return { kind: 'cap', closeAt: capOf(open, at, maxMs) };
  return { kind: 'extend' };
}

/** `end`, but no later than {@link AUTO_MAX_MS} after the stretch started. */
export function capOf(open: OpenStretch, end: Date, maxMs = AUTO_MAX_MS): Date {
  const cap = open.startedAt.getTime() + maxMs;
  return end.getTime() > cap ? new Date(cap) : end;
}

/** Has the stretch been silent long enough to be closed at `now`? */
export function isOver(open: OpenStretch, now: Date, gapMs = PRESENCE_GAP_MS): boolean {
  return now.getTime() - open.lastSeenAt.getTime() > gapMs;
}

/**
 * Stretches as the signs of life at `times` make them — the rule applied to a
 * whole day at once. Used by the tests, and a plain statement of what the
 * tracker does one event at a time.
 */
export function stretchesOf(times: Date[], gapMs = PRESENCE_GAP_MS, maxMs = AUTO_MAX_MS): { startedAt: Date; endedAt: Date }[] {
  const out: { startedAt: Date; endedAt: Date }[] = [];
  let open: OpenStretch | null = null;
  /** Last sign of life after a cap; nothing opens until a whole gap of quiet. */
  let held: Date | null = null;
  for (const at of [...times].sort((a, b) => a.getTime() - b.getTime())) {
    if (held) {
      if (at.getTime() - held.getTime() <= gapMs) {
        held = at;
        continue;
      }
      held = null;
    }
    const step = stepFor(open, at, gapMs, maxMs);
    if (step.kind === 'open') open = { startedAt: at, lastSeenAt: at };
    else if (step.kind === 'extend') open!.lastSeenAt = at;
    else if (step.kind === 'restart') {
      out.push({ startedAt: open!.startedAt, endedAt: step.closeAt });
      open = { startedAt: at, lastSeenAt: at };
    } else if (step.kind === 'cap') {
      out.push({ startedAt: open!.startedAt, endedAt: step.closeAt });
      open = null;
      held = at;
    }
  }
  if (open) out.push({ startedAt: open.startedAt, endedAt: open.lastSeenAt });
  return out;
}

/**
 * Minutes covered by these stretches, counting a minute once however many
 * stretches cover it: a «Пришёл» and the presence the box saw at the same
 * time are one hour of work, not two.
 */
export function unionMinutes(spans: { start: Date; end: Date }[]): number {
  const sorted = spans
    .filter((s) => s.end > s.start)
    .sort((a, b) => a.start.getTime() - b.start.getTime());
  let total = 0;
  let curStart = -1;
  let curEnd = -1;
  for (const s of sorted) {
    const a = s.start.getTime();
    const b = s.end.getTime();
    if (a > curEnd) {
      if (curEnd > curStart) total += curEnd - curStart;
      curStart = a;
      curEnd = b;
    } else if (b > curEnd) curEnd = b;
  }
  if (curEnd > curStart) total += curEnd - curStart;
  return total / 60_000;
}

/** Spans merged where they overlap or touch, in order — a shift as the cloud's table counts it. */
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

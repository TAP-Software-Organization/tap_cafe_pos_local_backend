import { DAY_MS, Licence } from './licence-rules';

export interface LicenceClock {
  /// The system clock: whatever the box has been told it is.
  now(): number;
  /// Milliseconds that cannot be set by hand. Only differences mean anything.
  mono(): number;
}

export const LICENCE_CLOCK = 'LICENCE_CLOCK';

export function systemClock(): LicenceClock {
  return { now: () => Date.now(), mono: () => performance.now() };
}

/// What survives a restart. Dates are ISO so a person can read the file.
export interface StoredTime {
  highestSeen: string;
  newestIssuedAt: string;
  clockAheadMs: number;
  blockedSince: string | null;
}

/// Beyond this the ladder has decided everything: day 22 has come and the
/// 24-hour limit on an open shift is over. One spare day on top.
const CEILING_AFTER_LICENCE_MS = 23 * DAY_MS;

/// How far a box may be ahead of a fresh licence before that is called a wrong
/// clock. The cloud's clock was once 20 hours out and Mado's box 3 hours out,
/// and the cloud may hand out a licence it signed some hours ago.
const HONEST_GAP_MS = 48 * 60 * 60 * 1000;

const SAVE_EVERY_MS = 15 * 60 * 1000;

/**
 * What time it is, as far as the licence is concerned.
 *
 * The rule, in full:
 *
 * 1. Effective now is the larger of the system clock and the highest time seen.
 *
 * 2. Highest seen keeps moving on the monotonic clock while the process runs.
 *    Remembering a number is not enough: a clock wound back on day 20 would
 *    otherwise freeze the box on day 20 for good. Hours the box is switched
 *    off with the clock wound back cannot be counted by anything on the box.
 *
 * 3. The system clock raises highest seen only up to the licence's ceiling,
 *    `max(validUntil, issuedAt) + 23 days`. A box in use climbs to that ceiling
 *    a day at a time, so a cafe that really stopped paying stays closed after
 *    the clock is wound back. A date past the ceiling still counts for the
 *    ladder while the clock says it, but it is not remembered. Most likely it
 *    is a mistyped year, and putting the date right has to heal the till with
 *    no internet. Nothing is lost: a date past the ceiling decides nothing the
 *    ceiling has not, and someone planning this can wind the clock back
 *    before the box boots anyway.
 *
 * 4. A verified licence with a later `issuedAt` than any before it is cloud
 *    time: highest seen becomes exactly that, up or down. Only strictly later,
 *    or replaying an old file would wind time back.
 *
 * 5. A licence fetched from the cloud is also a measurement: `issuedAt` is
 *    roughly now. A system clock more than 48 hours ahead of it is proven
 *    wrong, and the gap is subtracted until the next such licence. A file
 *    carried in by hand proves nothing, because it may be weeks old.
 */
export class LicenceTime {
  private highest = 0;
  /// Where the monotonic clock stood when `highest` was last set.
  private anchor: number;
  private newestIssuedAt = 0;
  private clockAheadMs = 0;
  private savedHighest = 0;
  private changed = false;

  /// When a licence put this box straight into BLOCKED, if one did.
  blockedSince: number | null = null;

  constructor(
    private readonly clock: LicenceClock,
    stored: StoredTime | null,
  ) {
    this.anchor = clock.mono();
    if (!stored) return;
    this.highest = this.savedHighest = Date.parse(stored.highestSeen);
    this.newestIssuedAt = Date.parse(stored.newestIssuedAt);
    this.clockAheadMs = stored.clockAheadMs;
    this.blockedSince = stored.blockedSince === null ? null : Date.parse(stored.blockedSince);
  }

  /// Rule 4 and 5. Says whether this licence told us anything new.
  believe(issuedAt: number, fromCloud: boolean): boolean {
    if (issuedAt <= this.newestIssuedAt) return false;
    this.newestIssuedAt = issuedAt;
    this.highest = issuedAt;
    this.anchor = this.clock.mono();
    if (fromCloud) {
      const gap = this.clock.now() - issuedAt;
      this.clockAheadMs = gap > HONEST_GAP_MS ? gap : 0;
    }
    this.changed = true;
    return true;
  }

  /// Rules 1 to 3: read the clocks and move highest seen forward.
  observe(licence: Licence): number {
    const system = this.clock.now() - this.clockAheadMs;
    const mono = this.clock.mono();
    const ticked = this.highest + (mono - this.anchor);
    const ceiling = Math.max(licence.validUntil, licence.issuedAt) + CEILING_AFTER_LICENCE_MS;
    this.highest = system <= ceiling ? Math.max(ticked, system) : ticked;
    this.anchor = mono;
    return Math.max(system, this.highest);
  }

  setBlockedSince(at: number | null): void {
    if (at === this.blockedSince) return;
    this.blockedSince = at;
    this.changed = true;
  }

  /// Cheap on purpose: reads happen on every order, a write only on news or
  /// every 15 minutes of movement.
  dueForSaving(): boolean {
    return this.changed || Math.abs(this.highest - this.savedHighest) >= SAVE_EVERY_MS;
  }

  stored(): StoredTime {
    return {
      highestSeen: new Date(this.highest).toISOString(),
      newestIssuedAt: new Date(this.newestIssuedAt).toISOString(),
      clockAheadMs: this.clockAheadMs,
      blockedSince: this.blockedSince === null ? null : new Date(this.blockedSince).toISOString(),
    };
  }

  saved(): void {
    this.savedHighest = this.highest;
    this.changed = false;
  }
}

/// A clock file that cannot be read is treated as no clock file at all.
export function parseStoredTime(text: string): StoredTime | null {
  try {
    const c = JSON.parse(text) as StoredTime;
    const dates = [c.highestSeen, c.newestIssuedAt, c.blockedSince ?? c.highestSeen];
    if (!dates.every((d) => Number.isFinite(Date.parse(d)))) return null;
    if (!Number.isFinite(c.clockAheadMs)) return null;
    return { ...c, blockedSince: c.blockedSince ?? null };
  } catch {
    return null;
  }
}

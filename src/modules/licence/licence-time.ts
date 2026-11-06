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
  notEnforced?: boolean;
}

/// Beyond this the ladder has decided everything: day 22 has come and the
/// 24-hour limit on an open shift is over. One spare day on top.
const CEILING_AFTER_LICENCE_MS = 23 * DAY_MS;

/// How far a box may be ahead of a fresh licence before that is called a wrong
/// clock. The cloud's clock was once 20 hours out and Mado's box 3 hours out,
/// and the cloud may hand out a licence it signed some hours ago.
const HONEST_GAP_MS = 48 * 60 * 60 * 1000;

/// How far the system clock may pull ahead of the monotonic clock within one
/// run before that is called a jump. Elapsed time cannot do it: the two run at
/// the same speed, so what is left is somebody or something setting the clock.
const JUMP_MS = 60 * 60 * 1000;

const SAVE_EVERY_MS = 15 * 60 * 1000;

/**
 * What time it is, as far as the licence is concerned.
 *
 * The rule, in full:
 *
 * 1. Effective now is the larger of the system clock and the highest time seen,
 *    unless the system clock is ahead by a step not believed (rule 4). Then it
 *    is highest seen alone.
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
 * 4. Within one run the same goes for a forward jump, at any distance: the
 *    system clock pulling more than an hour ahead of the monotonic clock is a
 *    clock being set, not time passing. It does not count and is not
 *    remembered, so a clock 40 days out for an hour leaves nothing behind. Only
 *    the first look after a start can believe a big step, because that is the
 *    one moment a gap can be real: the box may have been off for a month.
 *    A jump that sticks is remembered at the next restart.
 *
 * 5. A licence is cloud time, and highest seen becomes its `issuedAt`, up or
 *    down. A response from the cloud always counts, however it compares with
 *    the last: one wrong date from a cloud with a wrong clock must be undone by
 *    the next right one. A file carried in by hand has to be later than any
 *    before it, or replaying an old one would wind time back.
 *
 * 6. A licence fetched from the cloud is also a measurement: `issuedAt` is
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
  /// Rule 4: nothing has been compared against the monotonic clock in this run.
  private firstLook = true;

  /// When BLOCKED began for the licence held: its own day 22, or the moment a
  /// licence put the box there, if that was later.
  blockedSince: number | null = null;

  /// The cloud said enforcement does not apply to this branch. Kept on disk,
  /// because a box can be off or offline for as long as that stays true.
  notEnforced = false;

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
    this.notEnforced = stored.notEnforced === true;
  }

  /// What the box knows without taking the system clock's word for today:
  /// highest seen, as of the last `observe`.
  get trusted(): number {
    return this.highest;
  }

  /// Rule 5 and 6. Says whether this licence told us anything new.
  believe(issuedAt: number, fromCloud: boolean): boolean {
    if (!fromCloud && issuedAt <= this.newestIssuedAt) return false;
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

  /// A licence found on disk with nothing remembered, after the clock file was
  /// lost. Only then: a held licence with a wrong date must not undo the cloud.
  startFrom(issuedAt: number): void {
    if (this.highest === 0) this.believe(issuedAt, false);
  }

  /// Rules 1 to 4: read the clocks and move highest seen forward.
  observe(licence: Licence): number {
    const system = this.clock.now() - this.clockAheadMs;
    const mono = this.clock.mono();
    const ticked = this.highest + (mono - this.anchor);
    const ceiling = Math.max(licence.validUntil, licence.issuedAt) + CEILING_AFTER_LICENCE_MS;
    const jumped = !this.firstLook && system > ticked + JUMP_MS;
    this.firstLook = false;
    this.highest = system <= ceiling && !jumped ? Math.max(ticked, system) : ticked;
    this.anchor = mono;
    return jumped ? this.highest : Math.max(system, this.highest);
  }

  markBlocked(at: number): void {
    this.blockedSince = at;
    this.changed = true;
  }

  setNotEnforced(value: boolean): void {
    if (this.notEnforced === value) return;
    this.notEnforced = value;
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
      notEnforced: this.notEnforced,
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

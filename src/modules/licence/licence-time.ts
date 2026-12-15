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
  /// Rule 4. Older files do not have it, and older code ignores it.
  unconfirmed?: { seen: string; heldMs: number } | null;
}

/// A big step forward seen at a start, waiting to be believed.
interface Unconfirmed {
  /// The system clock at the last look.
  seen: number;
  /// Running time spent on that date, across restarts.
  heldMs: number;
}

/// Beyond this the ladder has decided everything: day 22 has come and the
/// 24-hour limit on an open shift is over. One spare day on top.
const CEILING_AFTER_LICENCE_MS = 23 * DAY_MS;

/// How far a box may be ahead of a fresh licence before that is called a wrong
/// clock. The cloud's clock was once 20 hours out and Mado's box 3 hours out,
/// and the cloud may hand out a licence it signed some hours ago. Also how much
/// a start may add to highest seen with no questions, so that a box switched
/// off at night or for a day goes on exactly as it did.
const HONEST_GAP_MS = 48 * 60 * 60 * 1000;

/// How far the system clock may pull ahead of the monotonic clock within one
/// run before that is called a jump. Elapsed time cannot do it: the two run at
/// the same speed, so what is left is somebody or something setting the clock.
const JUMP_MS = 60 * 60 * 1000;

/// How long the box must run on a date that a start stepped to before that date
/// is believed. The same day a shift gets, and long enough for a full service to
/// see the date on its receipts. Reboots do not count, because a blocked till
/// gets rebooted.
const CONFIRM_MS = DAY_MS;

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
 *    the clock is wound back. A date past the ceiling can still count for the
 *    ladder while the clock says it, but it is not remembered. Most likely it
 *    is a mistyped year, and putting the date right has to heal the till with
 *    no internet. Nothing is lost: a date past the ceiling decides nothing the
 *    ceiling has not, and someone planning this can wind the clock back
 *    before the box boots anyway.
 *
 * 4. Within one run the same goes for a forward jump, at any distance: the
 *    system clock pulling more than an hour ahead of the monotonic clock is a
 *    clock being set, not time passing. It does not count and is not
 *    remembered, so a clock 40 days out for an hour leaves nothing behind.
 *
 *    The first look after a start is the one moment a gap can be real, because
 *    the box may have been off for a month, and it looks the same as a date
 *    typed wrong before a reboot. So a step of up to 48 hours is believed, and a
 *    bigger one is held like a jump until the box has run for a day on that
 *    date, with the system clock keeping pace with the monotonic one. That day
 *    adds up across restarts, for a cafe that closes at night. Until then the
 *    ladder stays on highest seen, so a real month off costs its time a day
 *    late, not at all if a licence lands first, and a wrong date put right
 *    within the day leaves nothing. A date that goes back, or moves while the
 *    box runs, ends the wait.
 *
 * 5. A licence from the cloud is cloud time, and highest seen becomes its
 *    `issuedAt`, up or down. It always counts, however it compares with the
 *    last: one wrong date from a cloud with a wrong clock must be undone by the
 *    next right one. A file carried in by hand has to be later than any before
 *    it, or replaying an old one would wind time back. Even then it is only as
 *    good as a date some weeks old: it raises highest seen, and it lowers it
 *    only as far as the system clock has already gone, which is how a box with
 *    a wrong date remembered and the date since put right recovers offline.
 *    While the system clock agrees with highest seen a file changes nothing,
 *    however many genuine old copies a cafe has kept, and it never ends a wait
 *    under rule 4.
 *
 * 6. A licence fetched from the cloud is also a measurement: `issuedAt` is
 *    roughly now. A system clock more than 48 hours ahead of it is proven
 *    wrong, and the gap is subtracted until the next such licence. A file
 *    carried in by hand proves nothing, because it may be weeks old.
 *
 * 7. While the cloud says enforcement does not apply, the ladder is off and no
 *    date decides anything, so highest seen just follows the system clock, with
 *    no ceiling and no wait. When enforcement returns the box must know what
 *    day it is, or a shift opened that morning looks newer than the block. A
 *    wrong date kept this way only matters if a stand-down ends with no licence
 *    in hand, which is an operator's stop, and any later licence undoes it.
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
  private unconfirmed: Unconfirmed | null = null;

  /// When a step seen at a start was last believed, if it was in this run. Rule
  /// 4: a shift opened during the wait is on that date, so it looks newer than
  /// a block the ladder only now finds it is past.
  stepBelievedAt = 0;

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
    const step = stored.unconfirmed;
    if (step) this.unconfirmed = { seen: Date.parse(step.seen), heldMs: step.heldMs };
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
    this.changed = true;
    if (!fromCloud) {
      this.believeFile(issuedAt);
      return true;
    }
    this.highest = issuedAt;
    this.anchor = this.clock.mono();
    this.setUnconfirmed(null);
    const gap = this.clock.now() - issuedAt;
    this.clockAheadMs = gap > HONEST_GAP_MS ? gap : 0;
    return true;
  }

  /// Rule 5, for a file. The anchor stays, because the running time since the
  /// last look still belongs to any step on hold.
  private believeFile(issuedAt: number): void {
    const ticked = this.highest + (this.clock.mono() - this.anchor);
    const system = this.clock.now() - this.clockAheadMs;
    this.highest += Math.max(issuedAt, Math.min(ticked, system)) - ticked;
  }

  /// A licence found on disk with nothing remembered, after the clock file was
  /// lost. Only then: a held licence with a wrong date must not undo the cloud.
  startFrom(issuedAt: number): void {
    if (this.highest === 0) this.believe(issuedAt, false);
  }

  /// Rule 7. Never moves highest seen back: a clock wound back during a
  /// stand-down is still a clock wound back.
  keepUp(): void {
    const mono = this.clock.mono();
    const ticked = this.highest + (mono - this.anchor);
    this.highest = Math.max(ticked, this.clock.now() - this.clockAheadMs);
    this.anchor = mono;
    this.firstLook = false;
    this.setUnconfirmed(null);
  }

  /// Rules 1 to 4: read the clocks and move highest seen forward.
  observe(licence: Licence): number {
    const system = this.clock.now() - this.clockAheadMs;
    const mono = this.clock.mono();
    const ran = mono - this.anchor;
    const ticked = this.highest + ran;
    const ceiling = Math.max(licence.validUntil, licence.issuedAt) + CEILING_AFTER_LICENCE_MS;
    const jumped = this.aheadUnbelieved(system, ticked, ran);
    this.firstLook = false;
    this.highest = system <= ceiling && !jumped ? Math.max(ticked, system) : ticked;
    this.anchor = mono;
    return jumped ? this.highest : Math.max(system, this.highest);
  }

  /// Rule 4: is the system clock ahead by a step that does not count yet?
  private aheadUnbelieved(system: number, ticked: number, ran: number): boolean {
    if (system <= ticked + (this.firstLook ? HONEST_GAP_MS : JUMP_MS)) {
      this.setUnconfirmed(null);
      return false;
    }
    const before = this.unconfirmed?.heldMs ?? 0;
    this.setUnconfirmed(this.heldSoFar(system, ran));
    const held = this.unconfirmed?.heldMs ?? 0;
    if (before < CONFIRM_MS && held >= CONFIRM_MS) this.stepBelievedAt = system;
    return held < CONFIRM_MS;
  }

  /// Null is a plain jump: within a run that is never time passing, so it waits
  /// for the next start. Only a step a start saw can build up to being believed.
  private heldSoFar(system: number, ran: number): Unconfirmed | null {
    const step = this.unconfirmed;
    if (this.firstLook) {
      return { seen: system, heldMs: step && system >= step.seen ? step.heldMs : 0 };
    }
    if (!step) return null;
    /// A step that has served its day is believed, and a clock being set does
    /// not take that back. Past the ceiling the believed date is never written
    /// down — rule 3 — so the ladder reads it from the system clock on every
    /// call, and dropping the step here handed the ladder the date the box had
    /// before it was switched off: a blocked till opened again on a two-hour
    /// nudge, either way, and stayed open. The wait is what a nudge can end,
    /// not the verdict. This step ends where every step ends: when the clock
    /// comes back to trusted time, in the branch above.
    if (step.heldMs >= CONFIRM_MS) return { seen: system, heldMs: step.heldMs };
    if (Math.abs(system - step.seen - ran) > JUMP_MS) return null;
    return { seen: system, heldMs: step.heldMs + ran };
  }

  private setUnconfirmed(next: Unconfirmed | null): void {
    if ((next === null) !== (this.unconfirmed === null)) this.changed = true;
    this.unconfirmed = next;
    /// `stepBelievedAt` describes this step and nothing else, so it goes when
    /// the step does. Left standing, a date since put right still named the
    /// start of the block, and the next real block inherited it — handing a
    /// shift opened weeks inside that block another 24 hours.
    if (next === null) this.stepBelievedAt = 0;
  }

  markBlocked(at: number): void {
    this.blockedSince = at;
    this.changed = true;
  }

  /// Forget a start of the block that lies ahead of effective time.
  ///
  /// It can only have been written by a date that has since been put right,
  /// and while it stands it is a promise of 24 more hours on the day real time
  /// reaches it. Three weeks after the licence lapsed, a shift opened inside
  /// the block would have been allowed to order again — once, quietly.
  forgetBlockAhead(now: number): void {
    if (this.blockedSince === null || this.blockedSince <= now) return;
    this.blockedSince = null;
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
      unconfirmed: this.unconfirmed && {
        seen: new Date(this.unconfirmed.seen).toISOString(),
        heldMs: this.unconfirmed.heldMs,
      },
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
    const step = c.unconfirmed;
    const readable = Number.isFinite(Date.parse(step?.seen ?? '')) && Number.isFinite(step?.heldMs);
    return { ...c, blockedSince: c.blockedSince ?? null, unconfirmed: readable ? step : null };
  } catch {
    return null;
  }
}

import { HttpException, Inject, Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import type { KeyObject } from 'crypto';
import { readBoxBinding } from '../../common/box-binding';
import { writeFileAtomic } from '../../common/write-file-atomic';
import { licencePath, licenceTimePath, readIfPresent } from './licence-files';
import {
  blockedFrom,
  ladder,
  Licence,
  LicenceStatus,
  OPEN_SHIFT_LIMIT_MS,
  parsePublicKey,
  replacement,
  SignedLicence,
  verifyLicence,
} from './licence-rules';
import { LICENCE_CLOCK, LicenceTime, parseStoredTime } from './licence-time';
import type { LicenceClock, StoredTime } from './licence-time';

/// Where a licence came from. Only the cloud's says anything about the time now.
export type LicenceSource = 'cloud' | 'file';

export type AcceptOutcome = 'ADOPTED' | 'UNCHANGED' | 'OFF' | 'INVALID' | 'SHORTER' | 'NOT_SAVED';

const REPEAT_COMPLAINT_MS = 60 * 60 * 1000;

/**
 * Whether this box is still licensed, worked out from the signed file on disk
 * every time it is asked, never from a remembered answer.
 *
 * Fails open at every turn. No key: the mechanism does not exist. No file, or
 * a file that does not verify: the box runs as it always has. The price of a
 * mistake here is a stopped restaurant, so nothing in this class may throw
 * into an order except the one refusal it exists to make.
 *
 * The other half of that bargain is known and accepted: this runs on the
 * customer's machine, so whoever deletes the file or edits this code gets past
 * it. The licence stops ordinary dodging; what cannot be dodged lives in the cloud.
 */
@Injectable()
export class LicenceService implements OnModuleDestroy {
  private readonly log = new Logger(LicenceService.name);
  private readonly key: KeyObject | null;
  private readonly time: LicenceTime;
  private lastComplaint = { text: '', at: 0 };

  constructor(@Inject(LICENCE_CLOCK) private readonly clock: LicenceClock) {
    const raw = process.env.LICENCE_PUBLIC_KEY?.trim();
    this.key = raw ? parsePublicKey(raw) : null;
    if (raw && !this.key) {
      this.log.error('LICENCE_PUBLIC_KEY is not an Ed25519 public key; licence checks are off');
    }
    this.time = new LicenceTime(clock, this.key ? this.storedTime() : null);
  }

  get enabled(): boolean {
    return this.key !== null;
  }

  status(): LicenceStatus {
    if (!this.key) return { state: 'OFF', daysLeft: null, validUntil: null };
    if (this.standingDown()) return { state: 'NOT_ENFORCED', daysLeft: null, validUntil: null };
    const held = this.held();
    if (!held) return { state: 'NONE', daysLeft: null, validUntil: null };
    const { state, daysLeft } = this.step(held);
    return { state, daysLeft, validUntil: new Date(held.validUntil).toISOString() };
  }

  /**
   * The signed licence this box holds, for the guest tablets on its LAN.
   *
   * Handed over exactly as the cloud sent it, because a tablet checks the
   * signature itself rather than taking this box's word for anything. That is
   * the point of serving it at all: a tablet keeps its own menu and runs for
   * weeks out of reach, so one that trusted a live answer would light up the
   * moment a cafe that had stopped paying unplugged this box.
   *
   * No licence to hand over, and the caller is told why in the same words the
   * box uses about itself.
   */
  forTablets(): { state: LicenceStatus['state']; signed: SignedLicence | null } {
    if (!this.key) return { state: 'OFF', signed: null };
    if (this.standingDown()) return { state: 'NOT_ENFORCED', signed: null };
    const held = this.held();
    if (!held) return { state: 'NONE', signed: null };
    return { state: this.step(held).state, signed: held.signed };
  }

  /**
   * Refuse a new order once the box is BLOCKED, whichever way it came in.
   *
   * A shift that was already open when BLOCKED began carries on for up to 24
   * hours. BLOCKED begins at day 22, or at the moment a licence put the box
   * there, if that is later: a licence landing mid-shift with a date long past
   * must not stop a lunch service without warning.
   *
   * The 24 hours run on effective time, which a wrong date typed in mid-shift
   * does not touch, so it cannot end them all at once. A start of the block
   * later than effective time came from a date that has since been put right,
   * and counts for nothing.
   *
   * `openedAt` is the box's own clock, so winding it back to open a shift
   * "before" the block can buy at most what is left of those 24 hours.
   */
  assertNewOrdersOpen(shift: { openedAt: Date }): void {
    if (this.standingDown()) return;
    const held = this.held();
    if (!held) return;
    const step = this.step(held);
    if (step.state !== 'BLOCKED') return;

    const marked = this.time.blockedSince ?? 0;
    const began = Math.max(blockedFrom(held.validUntil), marked <= step.now ? marked : 0);
    const stillGoing = step.now <= began + OPEN_SHIFT_LIMIT_MS;
    if (shift.openedAt.getTime() <= began && stillGoing) return;

    throw new HttpException(
      {
        statusCode: 403,
        code: 'LICENCE_EXPIRED',
        message:
          'New orders are closed: the Zakazet licence has run out. ' +
          'Open orders can still be paid and closed. Check the date on the till, ' +
          'then contact Zakazet to renew.',
      },
      403,
    );
  }

  /// Take a licence from the cloud or from a person. Never throws: a bad or
  /// unwelcome licence leaves whatever is held exactly as it was.
  accept(signed: unknown, source: LicenceSource): AcceptOutcome {
    if (!this.key) return 'OFF';
    const checked = verifyLicence(signed, this.key, this.branchId());
    if ('reason' in checked) {
      this.complain(`licence from ${source} ignored: ${checked.reason}`);
      return 'INVALID';
    }
    const next = checked.licence;
    const current = this.held();
    const fromCloud = source === 'cloud';

    // A verified licence is what ends a stand-down, kept or not.
    const resumed = this.standingDown();
    this.time.setNotEnforced(false);

    // Before anything is judged by the date: the licence that says the clock
    // is wrong must not be turned down by that same wrong clock. It counts
    // even if the licence itself is not kept.
    this.time.believe(next.issuedAt, fromCloud);
    const now = this.time.observe(next);
    const wasBlocked = current ? ladder(current.validUntil, now).state === 'BLOCKED' : false;

    const verdict = replacement(current, next, now, fromCloud);
    if (verdict !== 'REPLACE') {
      if (current) this.settleBlock(current, wasBlocked, resumed, now);
      this.saveTime();
      if (verdict === 'SAME') return 'UNCHANGED';
      this.complain(`licence from ${source} ignored: it is shorter than the one held`);
      return 'SHORTER';
    }

    try {
      writeFileAtomic(licencePath(), JSON.stringify(next.signed), this.log);
    } catch (e: any) {
      this.complain(`could not store the licence: ${e?.message ?? e}`);
      return 'NOT_SAVED';
    }

    this.settleBlock(next, wasBlocked, resumed, now);
    this.saveTime();

    this.log.log(`licence stored: ${next.plan}, valid until ${new Date(next.validUntil).toISOString()}`);
    return 'ADOPTED';
  }

  /// The cloud says enforcement does not apply to this branch, or has lost the
  /// key it signs with. The box goes back to running as it always has, and any
  /// licence it holds stays on disk in case enforcement returns: the next
  /// verified licence picks the ladder up again.
  ///
  /// Reached only from the cloud's own answer to this box's sync token, never
  /// from anything on the box or on the LAN.
  standDown(): void {
    if (!this.key) return;
    if (!this.time.notEnforced) this.log.log('the cloud does not enforce a licence here');
    this.time.setNotEnforced(true);
    this.saveTime();
  }

  /// The cloud has an answer for this branch again, and it is `NO_LICENCE`: a
  /// stand-down is over, so a stop an operator set reaches this box. The licence
  /// on disk counts from here, with 24 hours for a shift already open.
  standBackUp(): void {
    if (!this.key || !this.standingDown()) return;
    this.time.setNotEnforced(false);
    const held = this.held();
    if (held) this.settleBlock(held, false, true, this.time.observe(held));
    this.saveTime();
  }

  /// A clean stop keeps the last few minutes of highest seen.
  onModuleDestroy(): void {
    if (this.key) this.saveTime(true);
  }

  /// The file on disk, checked from scratch on every read.
  private held(): Licence | null {
    if (!this.key) return null;
    try {
      const text = readIfPresent(licencePath());
      if (text === null) return null;
      const checked = verifyLicence(JSON.parse(text), this.key, this.branchId());
      if ('licence' in checked) return checked.licence;
      this.complain(`licence file ignored: ${checked.reason}`);
    } catch (e: any) {
      this.complain(`licence file ignored: ${e?.message ?? e}`);
    }
    return null;
  }

  /// Where the licence held stands right now. Writes down when BLOCKED began,
  /// so that losing the file cannot pass for a licence arriving late.
  private step(held: Licence): ReturnType<typeof ladder> & { now: number } {
    this.time.startFrom(held.issuedAt);
    const now = this.time.observe(held);
    // Before the ladder is read: a start of the block ahead of effective time
    // came from a date since put right, and counts for nothing. Said here, on
    // every read, rather than where it is used — it must not survive to be
    // believed again the day real time catches up with it.
    this.time.forgetBlockAhead(now);
    const step = ladder(held.validUntil, now);
    if (step.state === 'BLOCKED' && !this.blockKnown(held)) {
      this.time.markBlocked(Math.max(blockedFrom(held.validUntil), this.time.stepBelievedAt));
    }
    this.saveTime();
    return { ...step, now };
  }

  /// Has BLOCKED already begun for this licence, or one no longer than it?
  private blockKnown(licence: Licence): boolean {
    return (this.time.blockedSince ?? 0) > licence.validUntil;
  }

  /// A licence that puts a box into BLOCKED starts the 24 hours for a shift
  /// already open, but only on the way in. An expired licence is re-issued every
  /// hour, and fetched again after the file is deleted: if each of those counted,
  /// the 24 hours would never run out. A stand-down ending is a way in too, and
  /// so is a step seen at a start coming to be believed: see `step`.
  private settleBlock(held: Licence, wasBlocked: boolean, resumed: boolean, now: number): void {
    if (ladder(held.validUntil, now).state !== 'BLOCKED') return;
    if (resumed || (!wasBlocked && !this.blockKnown(held))) {
      this.time.markBlocked(Math.min(now, this.time.trusted));
    }
  }

  /// Is this box stood down? Keeps the time current if so: a stand-down can
  /// outlast a licence's ceiling and any number of restarts, and when it ends a
  /// shift opened that morning must still look older than the block.
  private standingDown(): boolean {
    if (!this.time.notEnforced) return false;
    this.time.keepUp();
    this.saveTime();
    return true;
  }

  /// Which branch this box serves: the same order of precedence as
  /// LocalBranchService, without the database, which this must not depend on.
  private branchId(): string | null {
    return (
      readBoxBinding().branchId ??
      process.env.LOCAL_BRANCH_ID ??
      process.env.SYNC_BRANCH_ID ??
      null
    );
  }

  private storedTime(): StoredTime | null {
    try {
      const text = readIfPresent(licenceTimePath());
      if (text === null) return null;
      const stored = parseStoredTime(text);
      if (!stored) this.complain('licence clock file ignored: unreadable');
      return stored;
    } catch (e: any) {
      this.complain(`licence clock file ignored: ${e?.message ?? e}`);
      return null;
    }
  }

  private saveTime(force = false): void {
    if (!force && !this.time.dueForSaving()) return;
    try {
      writeFileAtomic(licenceTimePath(), JSON.stringify(this.time.stored(), null, 2), this.log);
      this.time.saved();
    } catch (e: any) {
      this.complain(`could not store the licence clock: ${e?.message ?? e}`);
    }
  }

  /// Every read would otherwise repeat the same line on a busy till.
  private complain(text: string): void {
    const at = this.clock.mono();
    if (text === this.lastComplaint.text && at - this.lastComplaint.at < REPEAT_COMPLAINT_MS) return;
    this.lastComplaint = { text, at };
    this.log.warn(text);
  }
}

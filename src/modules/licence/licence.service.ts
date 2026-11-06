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
    const held = this.held();
    if (!held) return { state: 'NONE', daysLeft: null, validUntil: null };
    const { state, daysLeft } = ladder(held.validUntil, this.now(held));
    return { state, daysLeft, validUntil: new Date(held.validUntil).toISOString() };
  }

  /**
   * Refuse a new order once the box is BLOCKED, whichever way it came in.
   *
   * A shift that was already open when BLOCKED began carries on for up to 24
   * hours. BLOCKED begins at day 22, or at the moment a licence put the box
   * there, if that is later: a licence landing mid-shift with a date long past
   * must not stop a lunch service without warning.
   *
   * `openedAt` is the box's own clock, so winding it back to open a shift
   * "before" the block can buy at most what is left of those 24 hours.
   */
  assertNewOrdersOpen(shift: { openedAt: Date }): void {
    const held = this.held();
    if (!held) return;
    const now = this.now(held);
    if (ladder(held.validUntil, now).state !== 'BLOCKED') return;

    const began = Math.max(blockedFrom(held.validUntil), this.time.blockedSince ?? 0);
    if (shift.openedAt.getTime() <= began && now <= began + OPEN_SHIFT_LIMIT_MS) return;

    throw new HttpException(
      {
        statusCode: 403,
        code: 'LICENCE_EXPIRED',
        message:
          'New orders are closed: the Zakazet licence has run out. ' +
          'Open orders can still be paid and closed. Contact Zakazet to renew.',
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

    // Before anything is judged by the date: the licence that says the clock
    // is wrong must not be turned down by that same wrong clock. It counts
    // even if the licence itself is not kept.
    this.time.believe(next.issuedAt, source === 'cloud');
    const now = this.time.observe(next);

    const verdict = replacement(current, next, now);
    if (verdict !== 'REPLACE') {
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

    // Only on the way in. An expired licence is re-issued every hour, and if
    // each copy counted, the 24 hours would never run out. There is nothing to
    // clear on the way out: any later block starts after this date anyway.
    const wasBlocked = current ? ladder(current.validUntil, now).state === 'BLOCKED' : false;
    if (!wasBlocked && ladder(next.validUntil, now).state === 'BLOCKED') {
      this.time.markBlocked(now);
    }
    this.saveTime();

    this.log.log(`licence stored: ${next.plan}, valid until ${new Date(next.validUntil).toISOString()}`);
    return 'ADOPTED';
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

  private now(held: Licence): number {
    // A licence file put in place by hand is still a licence.
    this.time.believe(held.issuedAt, false);
    const now = this.time.observe(held);
    this.saveTime();
    return now;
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

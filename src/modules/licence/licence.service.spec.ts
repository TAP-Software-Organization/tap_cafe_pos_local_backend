import { HttpException, Logger } from '@nestjs/common';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { throwawayIssuer } from '../../../test/licence-issuer';
import { LicenceService } from './licence.service';
import { DAY_MS } from './licence-rules';

/// The real module, so a spy here is seen by the code under test.
const fs = jest.requireActual<typeof import('fs')>('fs');

const BRANCH = '11111111-1111-4111-8111-111111111111';
const HOUR = 60 * 60 * 1000;

/// One box: a private folder, its own key, and clocks that move by hand. The
/// system clock and the monotonic one are separate on purpose, because the
/// whole point of the second is that nobody can set it.
describe('LicenceService', () => {
  const issuer = throwawayIssuer();
  const validUntil = Date.UTC(2027, 1, 1);
  const issuedAt = validUntil - 30 * DAY_MS;
  const day = (n: number) => validUntil + n * DAY_MS;

  let dir: string;
  let system: number;
  let mono: number;
  const clock = { now: () => system, mono: () => mono };
  const saved = { ...process.env };

  const boot = () => new LicenceService(clock);
  const file = () => join(dir, 'licence.json');
  const clockFile = () => join(dir, 'licence-clock.json');
  const shift = (openedAt: number) => ({ openedAt: new Date(openedAt) });
  const refused = (service: LicenceService, s: { openedAt: Date }) => {
    try {
      service.assertNewOrdersOpen(s);
      return false;
    } catch (e) {
      expect((e as HttpException).getResponse()).toMatchObject({ code: 'LICENCE_EXPIRED' });
      return true;
    }
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'box-licence-'));
    process.env.SYNC_CONFIG_PATH = join(dir, 'sync-config.json');
    process.env.LOCAL_BRANCH_ID = BRANCH;
    process.env.LICENCE_PUBLIC_KEY = issuer.publicKeyPem;
    system = issuedAt;
    mono = 1_000;
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
    process.env = { ...saved };
  });

  /// A box holding the ordinary 30-day licence, issued today.
  function licensed(): LicenceService {
    const service = boot();
    expect(service.accept(issuer.licence(BRANCH, issuedAt, validUntil), 'cloud')).toBe('ADOPTED');
    return service;
  }

  /// Time really passing: both clocks move together.
  function passTo(at: number): void {
    mono += Math.max(0, at - system);
    system = at;
  }

  /// A box in use: read every day, so highest seen climbs the way it does on
  /// a real till, rather than one test jumping straight to the end.
  function liveThrough(service: LicenceService, fromDay: number, toDay: number) {
    for (let n = fromDay; n <= toDay; n++) {
      passTo(day(n));
      service.status();
    }
  }

  /// A box left on for some hours, read as a busy till reads it.
  function runFor(service: LicenceService, hours: number): void {
    for (let n = 0; n < hours; n++) {
      passTo(system + HOUR);
      service.status();
    }
  }

  /// The box comes back after a stop, reading whatever the clock now says.
  function restart(service: LicenceService): LicenceService {
    service.onModuleDestroy();
    return boot();
  }

  describe('with no key', () => {
    beforeEach(() => delete process.env.LICENCE_PUBLIC_KEY);

    it('does not exist', () => {
      const service = boot();

      expect(service.enabled).toBe(false);
      expect(service.status()).toEqual({ state: 'OFF', daysLeft: null, validUntil: null });
    });

    it('ignores a file that is on the disk, even an expired one', () => {
      writeFileSync(file(), JSON.stringify(issuer.licence(BRANCH, issuedAt, validUntil)));
      system = day(100);

      expect(refused(boot(), shift(day(100)))).toBe(false);
    });

    it('takes nothing and writes nothing', () => {
      const service = boot();

      expect(service.accept(issuer.licence(BRANCH, issuedAt, validUntil), 'file')).toBe('OFF');
      service.onModuleDestroy();
      expect(readdirSync(dir)).toEqual([]);
    });

    it('treats an empty key as no key', () => {
      process.env.LICENCE_PUBLIC_KEY = '   ';

      expect(boot().enabled).toBe(false);
    });
  });

  it('stays off, loudly, if the key is broken', () => {
    process.env.LICENCE_PUBLIC_KEY = 'this is not a key';

    const service = boot();

    expect(service.enabled).toBe(false);
    expect(Logger.prototype.error).toHaveBeenCalled();
  });

  describe('with a key and no licence file', () => {
    it('runs as it always has', () => {
      const service = boot();

      expect(service.status()).toEqual({ state: 'NONE', daysLeft: null, validUntil: null });
      expect(refused(service, shift(system))).toBe(false);
    });

    it('leaves nothing on the disk', () => {
      const service = boot();
      service.status();
      service.assertNewOrdersOpen(shift(system));

      expect(readdirSync(dir)).toEqual([]);
    });
  });

  describe('storing', () => {
    it('keeps the licence for the owner of the file alone', () => {
      licensed();

      expect(statSync(file()).mode & 0o777).toBe(0o600);
      expect(statSync(clockFile()).mode & 0o777).toBe(0o600);
    });

    it('tightens a file that was left open to others', () => {
      writeFileSync(file(), '{}');
      chmodSync(file(), 0o644);

      licensed();

      expect(statSync(file()).mode & 0o777).toBe(0o600);
    });

    it('tightens a temp file a crash left open to others', () => {
      const temp = `${file()}.${process.pid}.tmp`;
      writeFileSync(temp, 'half a fi');
      chmodSync(temp, 0o644);

      licensed();

      expect(statSync(file()).mode & 0o777).toBe(0o600);
    });

    it('leaves no temp file behind', () => {
      licensed();

      expect(readdirSync(dir).sort()).toEqual(['licence-clock.json', 'licence.json']);
    });

    it('stores the signed text exactly as it came', () => {
      const signed = issuer.licence(BRANCH, issuedAt, validUntil);

      boot().accept(signed, 'cloud');

      expect(JSON.parse(readFileSync(file(), 'utf8'))).toEqual(signed);
    });

    it('flushes before renaming, so a power cut cannot leave half a file', () => {
      const order: string[] = [];
      const fsync = jest.spyOn(fs, 'fsyncSync').mockImplementation(() => {
        order.push('fsync');
      });
      const rename = fs.renameSync;
      jest.spyOn(fs, 'renameSync').mockImplementation((a, b) => {
        order.push('rename');
        rename(a, b);
      });

      licensed();

      expect(fsync).toHaveBeenCalled();
      expect(order.slice(0, 2)).toEqual(['fsync', 'rename']);
    });

    it('says so when the disk refuses, and keeps what it had', () => {
      const service = licensed();
      const before = readFileSync(file(), 'utf8');
      jest.spyOn(fs, 'renameSync').mockImplementation(() => {
        throw new Error('disk full');
      });

      const next = issuer.licence(BRANCH, issuedAt + HOUR, validUntil + HOUR);

      expect(service.accept(next, 'cloud')).toBe('NOT_SAVED');
      expect(readFileSync(file(), 'utf8')).toBe(before);
    });
  });

  describe('every read checks the file again', () => {
    it('stops believing a file edited under it', () => {
      const service = licensed();
      expect(service.status().state).toBe('OK');

      const signed = JSON.parse(readFileSync(file(), 'utf8'));
      const edited = signed.payload.replace('2027-02-01', '2099-02-01');
      writeFileSync(file(), JSON.stringify({ ...signed, payload: edited }));

      expect(service.status().state).toBe('NONE');
      expect(Logger.prototype.warn).toHaveBeenCalledWith(expect.stringContaining('bad signature'));
    });

    it('ignores a licence for another branch', () => {
      const service = licensed();

      process.env.LOCAL_BRANCH_ID = '22222222-2222-4222-8222-222222222222';

      expect(service.status().state).toBe('NONE');
    });

    it('ignores a file that is not json', () => {
      const service = licensed();

      writeFileSync(file(), 'half a fi');

      expect(service.status().state).toBe('NONE');
    });

    it('does not fill the log on a busy till', () => {
      const service = licensed();
      writeFileSync(file(), 'half a fi');

      for (let i = 0; i < 50; i++) service.status();

      expect(Logger.prototype.warn).toHaveBeenCalledTimes(1);
    });

    it('turns down a bad licence and keeps the good one', () => {
      const service = licensed();
      const before = readFileSync(file(), 'utf8');

      const forged = throwawayIssuer().licence(BRANCH, issuedAt + HOUR, day(365));

      expect(service.accept(forged, 'file')).toBe('INVALID');
      expect(readFileSync(file(), 'utf8')).toBe(before);
    });

    it('replaces a damaged file with a good licence', () => {
      const service = licensed();
      writeFileSync(file(), 'half a fi');

      expect(service.accept(issuer.licence(BRANCH, issuedAt, validUntil), 'cloud')).toBe('ADOPTED');
      expect(service.status().state).toBe('OK');
    });
  });

  describe('a shorter licence', () => {
    it('does not replace a valid longer one', () => {
      const service = licensed();
      const before = readFileSync(file(), 'utf8');
      system = issuedAt + HOUR;

      const shorter = issuer.licence(BRANCH, issuedAt + HOUR, validUntil - DAY_MS);

      expect(service.accept(shorter, 'cloud')).toBe('SHORTER');
      expect(readFileSync(file(), 'utf8')).toBe(before);
    });

    it('replaces it once it has expired, if the new one is later', () => {
      const service = licensed();
      liveThrough(service, -1, 1);

      const shorter = issuer.licence(BRANCH, day(1), validUntil - DAY_MS);

      expect(service.accept(shorter, 'cloud')).toBe('ADOPTED');
    });

    it('does not replace an expired one if it is not later', () => {
      const service = licensed();
      liveThrough(service, -1, 1);

      const old = issuer.licence(BRANCH, issuedAt - DAY_MS, validUntil - DAY_MS);

      expect(service.accept(old, 'file')).toBe('SHORTER');
    });
  });

  describe('what the tablets are given', () => {
    it('hands over the signed licence exactly as it came', () => {
      const signed = issuer.licence(BRANCH, issuedAt, validUntil);
      const service = boot();
      service.accept(signed, 'cloud');

      const answer = service.forTablets();

      expect(answer.state).toBe('OK');
      // Byte for byte: a tablet checks this signature itself, and
      // re-serialising would break it.
      expect(answer.signed).toEqual(signed);
    });

    it('says the state a tablet needs, with nothing to hand over', () => {
      expect(boot().forTablets()).toEqual({ state: 'NONE', signed: null });
    });

    it('says OFF where the mechanism is not switched on', () => {
      delete process.env.LICENCE_PUBLIC_KEY;

      expect(boot().forTablets()).toEqual({ state: 'OFF', signed: null });
    });

    it('says NOT_ENFORCED while the cloud says so, and holds the licence back', () => {
      const service = licensed();
      service.standDown();

      expect(service.forTablets()).toEqual({ state: 'NOT_ENFORCED', signed: null });
    });

    it('still hands over a licence that has run out, so a tablet can see that too', () => {
      const service = licensed();
      liveThrough(service, -5, 23);

      const answer = service.forTablets();

      expect(answer.state).toBe('BLOCKED');
      expect(answer.signed).not.toBeNull();
    });
  });

  describe('the clock', () => {
    it('does not go back when the system clock does', () => {
      const service = licensed();
      liveThrough(service, -5, 3);
      expect(service.status().state).toBe('GRACE');

      system = day(-10);

      expect(service.status().state).toBe('GRACE');
    });

    it('stays closed when the clock is wound back past the block', () => {
      const service = licensed();
      liveThrough(service, -5, 23);
      expect(service.status().state).toBe('BLOCKED');

      system = day(-10);

      expect(service.status().state).toBe('BLOCKED');
      expect(refused(service, shift(system))).toBe(true);
    });

    it('buys no more than the 24 hours by opening a shift on a wound-back clock', () => {
      // The shift's own time comes from the system clock, so it can pass for
      // one opened before the block. The 24 hours are not on that clock.
      const service = licensed();
      liveThrough(service, -5, 21);
      system = day(21) + HOUR;
      service.status();

      system = day(-10);
      const backdated = shift(system);
      expect(refused(service, backdated)).toBe(false);

      mono += 25 * HOUR;
      expect(refused(service, backdated)).toBe(true);
    });

    it('remembers across a restart', () => {
      const service = licensed();
      liveThrough(service, -5, 22);
      service.onModuleDestroy();

      system = day(-10);

      expect(boot().status().state).toBe('BLOCKED');
    });

    it('keeps most of it through a power cut', () => {
      const service = licensed();
      liveThrough(service, -5, 22);

      system = day(-10);
      mono = 5;

      expect(boot().status().state).toBe('BLOCKED');
    });

    it('goes on ticking after the clock is wound back', () => {
      // Without this, winding back on day 20 freezes the box on day 20 for good.
      const service = licensed();
      liveThrough(service, -5, 20);
      system = day(-10);
      expect(service.status().state).toBe('LIMITED');

      mono += 2 * DAY_MS;

      expect(service.status().state).toBe('BLOCKED');
    });

    it('never falls behind the date a licence was issued', () => {
      // A box whose clock battery died wakes up in 2001 with a good licence.
      const service = licensed();
      system = Date.UTC(2001, 0, 1);

      expect(service.status()).toMatchObject({ state: 'OK', daysLeft: 30 });
    });

    it('takes no harm from a box 3 hours behind, like Mado in October', () => {
      system = issuedAt - 3 * HOUR;

      const service = licensed();

      expect(service.status()).toMatchObject({ state: 'OK', daysLeft: 30 });
    });

    it('takes no harm from a box 3 hours ahead', () => {
      system = issuedAt + 3 * HOUR;

      const service = licensed();

      expect(service.status().state).toBe('OK');
      expect(JSON.parse(readFileSync(clockFile(), 'utf8')).clockAheadMs).toBe(0);
    });

    it.each([
      ['ahead', 20],
      ['behind', -20],
    ])('takes no harm from a cloud 20 hours %s', (_name, hours) => {
      const service = boot();
      const skewed = issuedAt + hours * HOUR;

      service.accept(issuer.licence(BRANCH, skewed, skewed + 30 * DAY_MS), 'cloud');

      expect(service.status().state).toBe('OK');
      expect(JSON.parse(readFileSync(clockFile(), 'utf8')).clockAheadMs).toBe(0);
    });

    describe('recovering from a clock far ahead', () => {
      it('heals by itself once the date is put right, with no internet', () => {
        // A mistyped year on a paying cafe. The system clock ran away from the
        // monotonic one, so the ladder never hears of it.
        const service = licensed();
        liveThrough(service, -29, -25);

        system = day(365);
        expect(service.status().state).toBe('OK');

        system = day(-24);
        expect(service.status().state).toBe('OK');
      });

      it('heals after a restart too', () => {
        const service = licensed();
        system = day(365);
        service.status();
        service.onModuleDestroy();

        system = day(-24);

        expect(boot().status().state).toBe('OK');
      });

      it('recovers on a fresh licence when the mistake lasted a day of running', () => {
        // Ahead by few enough days to look like real time, and left long enough
        // to be taken for it. So it is remembered, and putting the date right is
        // not enough.
        const stopped = licensed();
        system = day(22);
        const service = restart(stopped);
        service.status();
        runFor(service, 24);
        expect(service.status().state).toBe('BLOCKED');
        system = day(-24);
        expect(service.status().state).toBe('BLOCKED');

        const fresh = issuer.licence(BRANCH, day(-24), day(6));
        service.accept(fresh, 'cloud');

        expect(service.status()).toMatchObject({ state: 'OK', daysLeft: 30 });
      });

      it('recovers on a fresh licence even if that licence is too short to keep', () => {
        const stopped = licensed();
        system = day(22);
        const service = restart(stopped);
        service.status();
        runFor(service, 24);
        system = day(-24);

        const short = issuer.licence(BRANCH, day(-24), validUntil - DAY_MS);

        expect(service.accept(short, 'cloud')).toBe('SHORTER');
        expect(service.status().state).toBe('OK');
      });

      it('recovers on a licence imported by hand as well', () => {
        const stopped = licensed();
        system = day(22);
        const service = restart(stopped);
        service.status();
        runFor(service, 24);
        system = day(-24);

        service.accept(issuer.licence(BRANCH, day(-25), day(6)), 'file');

        expect(service.status().state).toBe('OK');
      });

      it('recovers on a fresh cloud licence even with the clock still wrong', () => {
        const service = licensed();
        system = day(3650);
        service.status();

        // The cloud's date is -24; the box still thinks it is ten years on.
        service.accept(issuer.licence(BRANCH, day(-24), day(6)), 'cloud');

        expect(service.status()).toMatchObject({ state: 'OK', daysLeft: 30 });
        expect(refused(service, shift(day(-24)))).toBe(false);
      });

      it('keeps the correction across a restart, and goes on counting', () => {
        const service = licensed();
        system = day(3650);
        service.accept(issuer.licence(BRANCH, day(-24), day(6)), 'cloud');
        service.onModuleDestroy();

        system += 10 * DAY_MS;
        const after = boot();
        after.status();
        runFor(after, 24);

        expect(after.status()).toMatchObject({ state: 'OK', daysLeft: 19 });
      });

      it('drops the correction when a later licence finds the clock right', () => {
        const service = licensed();
        system = day(3650);
        service.accept(issuer.licence(BRANCH, day(-24), day(6)), 'cloud');

        system = day(-23);
        service.accept(issuer.licence(BRANCH, day(-23), day(7)), 'cloud');

        expect(JSON.parse(readFileSync(clockFile(), 'utf8')).clockAheadMs).toBe(0);
      });

      it('does not take a file by hand as proof that the clock is wrong', () => {
        // A carried file can be weeks old, so a gap between it and the clock
        // says nothing about the clock.
        const service = licensed();
        system = day(3650);

        service.accept(issuer.licence(BRANCH, day(-24), day(6)), 'file');

        expect(JSON.parse(readFileSync(clockFile(), 'utf8')).clockAheadMs).toBe(0);
      });
    });

    describe('a big step forward at a start', () => {
      /// Paid for 20 more days and offline, with a good clock.
      function paying(): LicenceService {
        const service = licensed();
        liveThrough(service, -29, -20);
        return service;
      }

      it('is not remembered, so correcting a wrong date is enough, with no internet', () => {
        const service = paying();

        system += 42 * DAY_MS;
        const wrong = restart(service);
        expect(wrong.status()).toMatchObject({ state: 'OK', daysLeft: 20 });
        expect(refused(wrong, shift(system))).toBe(false);

        system -= 42 * DAY_MS;
        const right = restart(wrong);

        expect(right.status()).toMatchObject({ state: 'OK', daysLeft: 20 });
        expect(refused(right, shift(system))).toBe(false);
      });

      it('is not confirmed by rebooting the till again and again', () => {
        let service = paying();
        system += 42 * DAY_MS;

        for (let n = 0; n < 5; n++) {
          service = restart(service);
          service.status();
          mono += 60_000;
          system += 60_000;
        }
        system -= 42 * DAY_MS;

        expect(restart(service).status()).toMatchObject({ state: 'OK', daysLeft: 20 });
      });

      it('leaves nothing behind after most of a day on the wrong date', () => {
        const service = paying();

        system += 42 * DAY_MS;
        const wrong = restart(service);
        wrong.status();
        runFor(wrong, 23);
        system -= 42 * DAY_MS;

        expect(wrong.status().state).toBe('OK');
        expect(restart(wrong).status().state).toBe('OK');
      });

      it('ends up lapsed, for good, after a real power-off past the paid date', () => {
        const service = paying();

        system = day(21);
        const back = restart(service);
        expect(back.status().state).toBe('OK');
        runFor(back, 23);
        expect(back.status().state).toBe('OK');

        runFor(back, 1);
        expect(back.status().state).toBe('BLOCKED');
        expect(refused(back, shift(system + 1))).toBe(true);

        system = day(-20);
        expect(back.status().state).toBe('BLOCKED');
        expect(restart(back).status().state).toBe('BLOCKED');
      });

      it('loses none of a real power-off inside the paid date', () => {
        const service = paying();

        system = day(-10);
        const back = restart(service);
        back.status();
        runFor(back, 24);

        expect(back.status()).toMatchObject({ state: 'OK', daysLeft: 9 });

        system = day(-20);
        expect(back.status()).toMatchObject({ state: 'OK', daysLeft: 9 });
      });

      it('adds the day up across a cafe that closes every night', () => {
        const service = paying();
        system = day(21);
        let box = restart(service);

        for (const opening of [10, 10]) {
          box.status();
          runFor(box, opening);
          expect(box.status().state).toBe('OK');
          system += 14 * HOUR;
          box = restart(box);
        }
        box.status();
        runFor(box, 4);

        expect(box.status().state).toBe('BLOCKED');
      });

      it('keeps what it has held through a power cut', () => {
        const service = paying();
        system = day(21);
        const back = restart(service);
        back.status();
        runFor(back, 23);

        mono = 5;
        const after = boot();
        after.status();
        runFor(after, 1);

        expect(after.status().state).toBe('BLOCKED');
      });

      it('starts the day over when the date goes back at a start', () => {
        const service = paying();
        system += 42 * DAY_MS;
        const first = restart(service);
        first.status();
        runFor(first, 23);

        system -= 5 * DAY_MS;
        const second = restart(first);
        second.status();
        runFor(second, 23);
        expect(second.status().state).toBe('OK');
      });

      it.each([
        ['forward', 3],
        ['back', -3],
      ])('lets go of the day when the date moves %s while it runs', (_way, days) => {
        const service = paying();
        system += 42 * DAY_MS;
        const first = restart(service);
        first.status();
        runFor(first, 12);

        system += days * DAY_MS;
        runFor(first, 13);
        expect(first.status().state).toBe('OK');

        system -= (42 + days) * DAY_MS;
        expect(restart(first).status()).toMatchObject({ state: 'OK', daysLeft: 19 });
      });

      it('takes a night off at its word, with nothing to wait for', () => {
        const service = paying();

        system += 14 * HOUR;
        const back = restart(service);
        expect(back.status()).toMatchObject({ state: 'OK', daysLeft: 20 });

        system -= 14 * HOUR;
        back.status();
        expect(JSON.parse(readFileSync(clockFile(), 'utf8')).highestSeen).toBe(
          new Date(day(-20) + 14 * HOUR).toISOString(),
        );
      });

      it('takes two days off at its word, and not a moment more', () => {
        const service = paying();
        system += 48 * HOUR;
        const back = restart(service);
        back.status();
        expect(JSON.parse(readFileSync(clockFile(), 'utf8')).highestSeen).toBe(
          new Date(system).toISOString(),
        );

        system += 48 * HOUR + 1;
        const later = restart(back);
        later.status();
        expect(JSON.parse(readFileSync(clockFile(), 'utf8')).highestSeen).not.toBe(
          new Date(system).toISOString(),
        );
      });

      it('is settled at once by a licence from the cloud', () => {
        const service = paying();
        system = day(22);
        const back = restart(service);
        back.status();

        back.accept(issuer.licence(BRANCH, system, validUntil), 'cloud');

        expect(back.status().state).toBe('BLOCKED');
        expect(JSON.parse(readFileSync(clockFile(), 'utf8')).unconfirmed).toBeNull();
      });

      it('counts a date past the ceiling once it has held, but never remembers it', () => {
        // Rule 3 stands: the box was really off that long or the year is wrong,
        // and after a full day both look the same.
        const service = paying();

        system = day(60);
        const back = restart(service);
        back.status();
        runFor(back, 24);
        expect(back.status().state).toBe('BLOCKED');

        system = day(-19);
        expect(back.status().state).toBe('OK');
      });

      it('leaves the older fields of the clock file as they were', () => {
        const service = paying();
        system += 42 * DAY_MS;
        restart(service).status();

        const stored = JSON.parse(readFileSync(clockFile(), 'utf8'));

        expect(stored).toMatchObject({
          highestSeen: new Date(day(-20)).toISOString(),
          newestIssuedAt: new Date(issuedAt).toISOString(),
          clockAheadMs: 0,
          blockedSince: null,
          notEnforced: false,
        });
      });

      it('reads a clock file from before this existed', () => {
        const service = paying();
        service.onModuleDestroy();
        const { unconfirmed: _gone, ...older } = JSON.parse(readFileSync(clockFile(), 'utf8'));
        writeFileSync(clockFile(), JSON.stringify(older));

        expect(boot().status()).toMatchObject({ state: 'OK', daysLeft: 20 });
      });

      it('does not throw the whole clock file away for a damaged step', () => {
        const service = paying();
        service.onModuleDestroy();
        const stored = JSON.parse(readFileSync(clockFile(), 'utf8'));
        writeFileSync(
          clockFile(),
          JSON.stringify({ ...stored, unconfirmed: { seen: 'nonsense', heldMs: 'nonsense' } }),
        );

        system = day(-30);

        expect(boot().status()).toMatchObject({ state: 'OK', daysLeft: 20 });
      });
    });

    describe('a cloud with a wrong clock, for one answer', () => {
      const today = () => day(-24);
      const inAYear = () => today() + 365 * DAY_MS;

      /// Paid for 200 more days, and the cloud thinks it is next year.
      function misled(): LicenceService {
        const service = licensed();
        passTo(today());
        service.status();
        service.accept(issuer.licence(BRANCH, inAYear(), today() + 200 * DAY_MS), 'cloud');
        expect(service.status().state).toBe('BLOCKED');
        return service;
      }

      it('is undone by the next right one', () => {
        const service = misled();

        service.accept(issuer.licence(BRANCH, today(), today() + 30 * DAY_MS), 'cloud');

        expect(service.status()).toMatchObject({ state: 'OK', daysLeft: 200 });
      });

      it('stays undone, on every read and after a restart', () => {
        const service = misled();
        service.accept(issuer.licence(BRANCH, today(), today() + 30 * DAY_MS), 'cloud');

        service.status();
        expect(service.status().state).toBe('OK');
        expect(restart(service).status().state).toBe('OK');
      });

      it('does not leave a date that keeps a shorter correction out', () => {
        const service = boot();
        service.accept(issuer.licence(BRANCH, inAYear(), day(1)), 'cloud');
        system = day(2);
        service.accept(issuer.licence(BRANCH, day(2), day(2)), 'cloud');

        passTo(day(3));
        expect(service.accept(issuer.licence(BRANCH, day(3), day(-1)), 'cloud')).toBe('ADOPTED');
      });

      it('leaves a file by hand as strict as it was', () => {
        const service = misled();
        service.accept(issuer.licence(BRANCH, today(), today() + 30 * DAY_MS), 'cloud');

        service.accept(issuer.licence(BRANCH, today() - DAY_MS, today() + 30 * DAY_MS), 'file');

        expect(JSON.parse(readFileSync(clockFile(), 'utf8')).newestIssuedAt).toBe(
          new Date(today()).toISOString(),
        );
      });
    });

    describe('a forward jump while the box is running', () => {
      it('leaves nothing behind once the date is put right, with no link', () => {
        const service = licensed();
        liveThrough(service, -29, -29);

        system += 40 * DAY_MS;
        mono += HOUR;
        expect(service.status()).toMatchObject({ state: 'OK', daysLeft: 29 });

        system -= 40 * DAY_MS;
        expect(service.status()).toMatchObject({ state: 'OK', daysLeft: 29 });
      });

      it('is held like any other step if the box starts up with the date still wrong', () => {
        const service = licensed();
        liveThrough(service, -29, -29);
        system += 40 * DAY_MS;
        const after = restart(service);
        expect(after.status()).toMatchObject({ state: 'OK', daysLeft: 29 });

        runFor(after, 24);
        expect(after.status().state).toBe('LIMITED');

        system -= 40 * DAY_MS;

        expect(after.status().state).toBe('LIMITED');
      });

      it('lets an ordinary correction of a few minutes through', () => {
        const service = licensed();
        liveThrough(service, -29, -29);

        system += 50 * 60 * 1000;
        service.status();
        system -= 50 * 60 * 1000;

        expect(JSON.parse(JSON.stringify(service.status()))).toMatchObject({ state: 'OK' });
        service.onModuleDestroy();
        const seen = Date.parse(JSON.parse(readFileSync(clockFile(), 'utf8')).highestSeen);
        expect(seen).toBe(day(-29) + 50 * 60 * 1000);
      });
    });

    describe('a licence carried in by hand', () => {
      /// Lapsed, BLOCKED, with a good clock and a shift opened long before.
      function lapsed(): LicenceService {
        const service = licensed();
        liveThrough(service, -5, 26);
        expect(service.status().state).toBe('BLOCKED');
        return service;
      }
      const oldAndUnused = () => issuer.licence(BRANCH, day(2), validUntil);

      it('does not unblock a lapsed box because it is old and unused', () => {
        const service = lapsed();

        expect(service.accept(oldAndUnused(), 'file')).toBe('ADOPTED');

        expect(service.status().state).toBe('BLOCKED');
        expect(refused(service, shift(system))).toBe(true);
      });

      it('stays blocked a day, ten days and a reboot later', () => {
        const service = lapsed();
        service.accept(oldAndUnused(), 'file');

        runFor(service, 24);
        expect(service.status().state).toBe('BLOCKED');
        passTo(system + 10 * DAY_MS);
        expect(service.status().state).toBe('BLOCKED');
        expect(restart(service).status().state).toBe('BLOCKED');
      });

      it('buys nothing from a stack of copies, one after another', () => {
        const service = lapsed();

        for (let n = 2; n < 20; n++) {
          service.accept(issuer.licence(BRANCH, day(n), validUntil), 'file');
          expect(service.status().state).toBe('BLOCKED');
          runFor(service, 1);
        }
      });

      it('does not start the 24 hours of a shift again', () => {
        const service = lapsed();
        const open = shift(day(20));

        service.accept(oldAndUnused(), 'file');

        expect(refused(service, open)).toBe(true);
      });

      it('lifts a block at once when it is fresh', () => {
        const service = lapsed();

        const fresh = issuer.licence(BRANCH, system, system + 30 * DAY_MS);

        expect(service.accept(fresh, 'file')).toBe('ADOPTED');
        expect(service.status()).toMatchObject({ state: 'OK', daysLeft: 30 });
        expect(refused(service, shift(system))).toBe(false);
      });

      it('lifts a block at once when it was signed days before it got here', () => {
        const service = lapsed();

        const carried = issuer.licence(BRANCH, system - 3 * DAY_MS, system + 27 * DAY_MS);

        expect(service.accept(carried, 'file')).toBe('ADOPTED');
        expect(service.status()).toMatchObject({ state: 'OK', daysLeft: 27 });
        expect(refused(service, shift(system))).toBe(false);
      });

      it('counts the days it spent on the road', () => {
        const service = licensed();
        liveThrough(service, -29, -20);

        service.accept(issuer.licence(BRANCH, day(-25), day(5)), 'file');

        expect(service.status()).toMatchObject({ state: 'OK', daysLeft: 25 });
      });

      it('loses no time on a till nobody has read for hours', () => {
        const service = lapsed();
        passTo(system + 5 * HOUR);

        service.accept(oldAndUnused(), 'file');

        expect(JSON.parse(readFileSync(clockFile(), 'utf8')).highestSeen).toBe(
          new Date(system).toISOString(),
        );
        expect(service.status().state).toBe('BLOCKED');
      });

      it('does not end the wait on a step seen at a start', () => {
        const service = licensed();
        liveThrough(service, -29, -20);
        system = day(21);
        const back = restart(service);
        back.status();
        runFor(back, 12);

        back.accept(issuer.licence(BRANCH, day(-25), day(0)), 'file');
        runFor(back, 12);

        expect(back.status().state).toBe('BLOCKED');
      });
    });

    it('will not let an old file wind time back', () => {
      const service = licensed();
      liveThrough(service, -5, 22);

      // Genuine and signed, and from before: it says nothing new about the time.
      service.accept(issuer.licence(BRANCH, issuedAt - DAY_MS, validUntil), 'file');

      system = day(-10);
      expect(service.status().state).toBe('BLOCKED');
    });

    it('will not let an old file wind time back after the licence is deleted', () => {
      const service = licensed();
      liveThrough(service, -5, 22);
      rmSync(file());

      service.accept(issuer.licence(BRANCH, issuedAt - DAY_MS, validUntil), 'file');

      system = day(-10);
      expect(service.status().state).toBe('BLOCKED');
    });

    it('does not write on every read', () => {
      const service = licensed();
      const write = jest.spyOn(fs, 'renameSync');

      for (let i = 0; i < 100; i++) {
        system += 1_000;
        service.status();
      }

      expect(write.mock.calls.length).toBeLessThanOrEqual(1);
    });

    it('writes once the time has moved on far enough', () => {
      const service = licensed();
      const write = jest.spyOn(fs, 'renameSync');

      system += 20 * 60 * 1000;
      service.status();

      expect(write).toHaveBeenCalledTimes(1);
    });

    it('takes the licence date as a floor if its clock file is lost', () => {
      // The file gone and the clock battery dead, both at once.
      licensed().onModuleDestroy();
      rmSync(clockFile());
      system = Date.UTC(2001, 0, 1);

      expect(boot().status()).toMatchObject({ state: 'OK', daysLeft: 30 });
    });

    it('starts again from the licence if its clock file is damaged', () => {
      licensed().onModuleDestroy();
      writeFileSync(clockFile(), 'nonsense');

      const service = boot();

      expect(service.status()).toMatchObject({ state: 'OK', daysLeft: 30 });
      expect(Logger.prototype.warn).toHaveBeenCalled();
    });
  });

  describe('closing new orders', () => {
    const firstMoment = day(21) + 1;

    it('leaves the last LIMITED day alone', () => {
      const service = licensed();
      liveThrough(service, -5, 21);

      expect(refused(service, shift(day(21) - HOUR))).toBe(false);
    });

    it('lets a shift open before day 22 carry on across it', () => {
      const service = licensed();
      liveThrough(service, -5, 21);
      const open = shift(day(21) - HOUR);

      passTo(firstMoment + 8 * HOUR);

      expect(service.status().state).toBe('BLOCKED');
      expect(refused(service, open)).toBe(false);
    });

    it('closes for a shift opened after it', () => {
      const service = licensed();
      liveThrough(service, -5, 21);

      passTo(firstMoment + 8 * HOUR);

      expect(refused(service, shift(firstMoment))).toBe(true);
    });

    it('gives that shift 24 hours and not a moment more', () => {
      const service = licensed();
      liveThrough(service, -5, 21);
      const open = shift(day(21) - HOUR);

      passTo(day(21) + 24 * HOUR);
      expect(refused(service, open)).toBe(false);

      passTo(system + 1);
      expect(refused(service, open)).toBe(true);
    });

    it('counts those 24 hours on the same clock, wound back or not', () => {
      const service = licensed();
      liveThrough(service, -5, 21);
      const open = shift(day(21) - HOUR);
      system = firstMoment;
      service.status();

      system = day(-10);
      mono += 25 * HOUR;

      expect(refused(service, open)).toBe(true);
    });

    it('does not let a shift left open from long ago through', () => {
      const stopped = licensed();
      liveThrough(stopped, -5, 21);
      const ancient = shift(day(-5));

      // Off over the block, so the first look after it sees days gone by.
      system = day(23);

      expect(refused(restart(stopped), ancient)).toBe(true);
    });

    describe('a wrong date typed in mid-shift', () => {
      it('does not end the shift', () => {
        const service = licensed();
        liveThrough(service, -29, -20);
        const open = shift(day(-20) - HOUR);

        system = day(400);

        expect(service.status().state).toBe('OK');
        expect(refused(service, open)).toBe(false);
      });

      it('does not close new orders either, until or after the date is put right', () => {
        // A year typed wrong with the box running: the old shift was never the
        // only one at risk, the next one opens on that same wrong date.
        const service = licensed();
        liveThrough(service, -29, -20);

        system = day(400);

        expect(service.status()).toMatchObject({ state: 'OK', daysLeft: 20 });
        expect(refused(service, shift(day(400)))).toBe(false);

        system = day(-20);

        expect(service.status()).toMatchObject({ state: 'OK', daysLeft: 20 });
      });

      it('still ends a shift whose 24 hours are really over', () => {
        const service = licensed();
        liveThrough(service, 15, 22);
        const open = shift(day(15));
        passTo(day(22) + HOUR);
        system = day(400);

        expect(refused(service, open)).toBe(true);
      });

      it('tells whoever is refused to look at the date', () => {
        const service = licensed();
        liveThrough(service, -5, 22);
        system = day(400);

        let thrown: unknown;
        try {
          service.assertNewOrdersOpen(shift(day(400)));
        } catch (e) {
          thrown = e;
        }

        expect((thrown as HttpException).getResponse()).toMatchObject({
          message: expect.stringContaining('Check the date on the till'),
        });
      });
    });

    describe('when a step seen at a start comes to be believed', () => {
      /// Off from day -10, on again 8 hours short of a day before `hold` ends:
      /// the shift opens, and the date is believed in the middle of it.
      function midShift(backOn: number): { box: LicenceService; open: { openedAt: Date } } {
        const service = licensed();
        liveThrough(service, -29, -10);
        system = day(backOn);
        const box = restart(service);
        box.status();
        runFor(box, 16);
        const open = shift(system);
        expect(refused(box, open)).toBe(false);
        return { box, open };
      }

      const cases: [string, number][] = [
        ['under the ceiling', 21.5],
        ['past the ceiling', 30],
      ];

      it.each(cases)('gives the shift open then its 24 hours, %s', (_where, backOn) => {
        const { box, open } = midShift(backOn);

        runFor(box, 8);

        expect(box.status().state).toBe('BLOCKED');
        expect(refused(box, open)).toBe(false);
      });

      it.each(cases)('and not a moment more, %s', (_where, backOn) => {
        const { box, open } = midShift(backOn);
        runFor(box, 8);

        passTo(system + 24 * HOUR);
        expect(refused(box, open)).toBe(false);

        passTo(system + 1);
        expect(refused(box, open)).toBe(true);
      });

      it.each(cases)('still refuses a shift opened after it, %s', (_where, backOn) => {
        const { box } = midShift(backOn);
        runFor(box, 8);

        expect(refused(box, shift(system + 1))).toBe(true);
      });

      it('remembers across a restart when it began', () => {
        const { box, open } = midShift(21.5);
        runFor(box, 8);
        const began = system;

        passTo(began + 2 * HOUR);
        const after = restart(box);

        expect(refused(after, open)).toBe(false);
        passTo(began + 24 * HOUR + 1);
        expect(refused(after, open)).toBe(true);
      });

      it('gives nothing to a box that was blocked before it went off', () => {
        const service = licensed();
        liveThrough(service, -5, 24);
        system = day(40);
        const box = restart(service);
        box.status();

        expect(refused(box, shift(system))).toBe(true);
        runFor(box, 24);
        expect(refused(box, shift(system))).toBe(true);
      });

      it.each([
        ['forward', 2 * HOUR],
        ['back', -2 * HOUR],
      ])('is not un-believed by the clock being nudged %s mid-run', (_way, nudge) => {
        // Card #153, defect 1. Past the ceiling the believed date is never
        // written down — the ladder reads it from the clock on every call — so
        // dropping the step hands the ladder a date from before the box was
        // switched off, and a blocked till opens again.
        const service = licensed();
        liveThrough(service, -29, -20);
        system = day(40);
        const box = restart(service);
        box.status();
        runFor(box, 24);
        expect(box.status().state).toBe('BLOCKED');
        const open = shift(system + 1);
        expect(refused(box, open)).toBe(true);

        // Somebody sets the clock two hours. Elapsed time cannot do this, and
        // it says nothing about the date the box has already lived a day on.
        system += nudge;

        expect(box.status().state).toBe('BLOCKED');
        expect(refused(box, open)).toBe(true);

        // And it does not come back three days later either.
        runFor(box, 72);
        expect(box.status().state).toBe('BLOCKED');
        expect(refused(box, open)).toBe(true);
      });

      it('does not hand a shift 24 hours when real time reaches a date since put right', () => {
        // Card #153, defect 2. Same shape as the year typed wrong below, but
        // the date is days ahead rather than years, so real time gets there:
        // the start of the block that date wrote is still on disk when the
        // licence genuinely lapses, and it counts a second time.
        const service = licensed();
        liveThrough(service, -29, -20);
        system = day(40);
        const box = restart(service);
        box.status();
        runFor(box, 24);
        expect(box.status().state).toBe('BLOCKED');

        system = day(-20);
        expect(box.status().state).toBe('OK');

        // The cafe really stops paying, with the clock right the whole way.
        // A shift opened on day 30 is well inside the block, whose own start
        // is day 21, so there is no reading at which it may still order.
        for (let n = -19; n <= 45; n++) {
          passTo(day(n));
          if (box.status().state === 'BLOCKED') {
            expect(refused(box, shift(day(30)))).toBe(true);
          }
        }
        expect(box.status().state).toBe('BLOCKED');
      });

      it('cannot switch the block off with a year typed wrong and put right', () => {
        // Believed for a day past the ceiling, the date marks the block's start
        // years ahead. Put right, that start must not hold the next block open.
        const service = licensed();
        liveThrough(service, -29, -20);
        system = day(400);
        const box = restart(service);
        box.status();
        runFor(box, 24);
        expect(box.status().state).toBe('BLOCKED');

        system = day(-20);
        expect(box.status().state).toBe('OK');
        liveThrough(box, -19, 22);
        passTo(system + HOUR);

        expect(box.status().state).toBe('BLOCKED');
        expect(refused(box, shift(day(20)))).toBe(true);
        expect(refused(box, shift(system))).toBe(true);
      });
    });

    describe('a lapsed licence imported under a date far ahead', () => {
      it('cannot put the start of the block in the future', () => {
        // A file proves nothing about the clock, so nothing corrects it. Stored
        // as it stands, this would keep new orders open for years.
        system = validUntil;
        const service = boot();
        service.accept(issuer.licence(BRANCH, system, system + 60 * DAY_MS), 'cloud');
        const trusted = system;

        rmSync(file());
        system = trusted + 5 * 365 * DAY_MS;
        service.accept(issuer.licence(BRANCH, trusted + 1, trusted - 40 * DAY_MS), 'file');

        expect(JSON.parse(readFileSync(clockFile(), 'utf8')).blockedSince).toBe(
          new Date(trusted + 1).toISOString(),
        );

        system = trusted + 2 * DAY_MS;
        mono += 2 * DAY_MS;
        expect(refused(service, shift(trusted + DAY_MS))).toBe(true);
      });
    });

    describe('losing the licence file while BLOCKED', () => {
      it('does not start the 24 hours again', () => {
        const service = licensed();
        liveThrough(service, -5, 21);
        const open = shift(day(21) - HOUR);
        passTo(day(22) + 2 * HOUR);
        expect(refused(service, open)).toBe(true);

        rmSync(file());
        service.accept(issuer.licence(BRANCH, system, validUntil), 'cloud');

        expect(refused(service, open)).toBe(true);
      });

      it('does not start them again when a late licence began them', () => {
        system = validUntil;
        const service = boot();
        const open = shift(system - HOUR);
        const lapsed = () => issuer.licence(BRANCH, system, validUntil - 40 * DAY_MS);
        service.accept(lapsed(), 'cloud');

        passTo(system + 25 * HOUR);
        rmSync(file());
        service.accept(lapsed(), 'cloud');

        expect(refused(service, open)).toBe(true);
      });
    });

    describe('when a licence puts the box there mid-shift', () => {
      const lapsed = validUntil - 40 * DAY_MS;
      beforeEach(() => {
        system = validUntil;
      });

      it('gives the open shift its 24 hours from then', () => {
        const service = boot();
        const open = shift(system - HOUR);

        service.accept(issuer.licence(BRANCH, system, lapsed), 'cloud');
        expect(service.status().state).toBe('BLOCKED');
        expect(refused(service, open)).toBe(false);

        passTo(system + 24 * HOUR);
        expect(refused(service, open)).toBe(false);

        passTo(system + 1);
        expect(refused(service, open)).toBe(true);
      });

      it('does not start the 24 hours again on every hourly copy', () => {
        const service = boot();
        const open = shift(system - HOUR);
        service.accept(issuer.licence(BRANCH, system, lapsed), 'cloud');

        for (let hour = 0; hour < 25; hour++) {
          system += HOUR;
          service.accept(issuer.licence(BRANCH, system, lapsed), 'cloud');
        }

        expect(refused(service, open)).toBe(true);
      });

      it('still refuses a shift opened after it', () => {
        const service = boot();
        service.accept(issuer.licence(BRANCH, system, lapsed), 'cloud');

        expect(refused(service, shift(system + 1))).toBe(true);
      });

      it('remembers across a restart when it began', () => {
        const service = boot();
        const open = shift(system - HOUR);
        service.accept(issuer.licence(BRANCH, system, lapsed), 'cloud');
        service.onModuleDestroy();

        system += 25 * HOUR;

        expect(refused(boot(), open)).toBe(true);
      });
    });

    it('opens again the moment a paid licence lands', () => {
      const service = licensed();
      liveThrough(service, -5, 22);
      expect(refused(service, shift(system))).toBe(true);

      service.accept(issuer.licence(BRANCH, system, system + 30 * DAY_MS), 'cloud');

      expect(service.status()).toMatchObject({ state: 'OK', daysLeft: 30 });
      expect(refused(service, shift(system))).toBe(false);
    });

    it('says why, in words and in a code an app can act on', () => {
      const service = licensed();
      liveThrough(service, -5, 22);

      let thrown: unknown;
      try {
        service.assertNewOrdersOpen(shift(system));
      } catch (e) {
        thrown = e;
      }

      expect((thrown as HttpException).getStatus()).toBe(403);
      expect((thrown as HttpException).getResponse()).toEqual({
        statusCode: 403,
        code: 'LICENCE_EXPIRED',
        message: expect.stringContaining('contact Zakazet'),
      });
    });
  });

  describe('when the cloud says it does not enforce here', () => {
    function blocked(): LicenceService {
      const service = licensed();
      liveThrough(service, -5, 23);
      expect(refused(service, shift(system))).toBe(true);
      return service;
    }

    it('takes the ladder off at once', () => {
      const service = blocked();

      service.standDown();

      expect(service.status()).toEqual({ state: 'NOT_ENFORCED', daysLeft: null, validUntil: null });
      expect(refused(service, shift(system))).toBe(false);
    });

    it('keeps the licence on the disk', () => {
      const service = blocked();
      const before = readFileSync(file(), 'utf8');

      service.standDown();

      expect(readFileSync(file(), 'utf8')).toBe(before);
    });

    it('survives a reboot, however long the box stays offline', () => {
      const service = blocked();
      service.standDown();

      system += 365 * DAY_MS;
      const after = boot();

      expect(after.status().state).toBe('NOT_ENFORCED');
      expect(refused(after, shift(system))).toBe(false);
    });

    it('survives a power cut straight after', () => {
      const service = blocked();

      service.standDown();

      expect(JSON.parse(readFileSync(clockFile(), 'utf8')).notEnforced).toBe(true);
    });

    it('holds on a box with no licence yet', () => {
      const service = boot();

      service.standDown();

      expect(boot().status().state).toBe('NOT_ENFORCED');
    });

    it('ends with the next verified licence', () => {
      const service = blocked();
      service.standDown();

      service.accept(issuer.licence(BRANCH, system, system + 3 * DAY_MS), 'cloud');

      expect(service.status()).toMatchObject({ state: 'WARNING', daysLeft: 3 });
      expect(boot().status().state).toBe('WARNING');
    });

    it('ends even if that licence is not one to keep', () => {
      const service = licensed();
      passTo(day(-20));
      service.standDown();

      service.accept(issuer.licence(BRANCH, system, day(-5)), 'cloud');

      expect(service.status()).toMatchObject({ state: 'OK', daysLeft: 20 });
    });

    it('is not ended by a forgery', () => {
      const service = blocked();
      service.standDown();

      service.accept(throwawayIssuer().licence(BRANCH, system, system + DAY_MS), 'cloud');

      expect(service.status().state).toBe('NOT_ENFORCED');
    });

    it('gives a shift already open its 24 hours when enforcement returns', () => {
      const service = blocked();
      service.standDown();
      passTo(system + 30 * DAY_MS);
      const open = shift(system - HOUR);

      service.accept(issuer.licence(BRANCH, system, validUntil), 'cloud');

      expect(service.status().state).toBe('BLOCKED');
      expect(refused(service, open)).toBe(false);
      expect(refused(service, shift(system + 1))).toBe(true);
    });

    it('gives those 24 hours even if the licence that ended it changed nothing', () => {
      const service = blocked();
      service.standDown();
      passTo(system + 30 * DAY_MS);
      const open = shift(system - HOUR);

      const same = JSON.parse(readFileSync(file(), 'utf8'));
      expect(service.accept(same, 'file')).toBe('UNCHANGED');

      expect(service.status().state).toBe('BLOCKED');
      expect(refused(service, open)).toBe(false);
    });

    it('ends on NO_LICENCE: the licence held counts again, for good', () => {
      const service = blocked();
      service.standDown();

      service.standBackUp();

      expect(service.status().state).toBe('BLOCKED');
      expect(boot().status().state).toBe('BLOCKED');
    });

    it('gives a shift already open its 24 hours then too', () => {
      const service = blocked();
      service.standDown();
      passTo(system + 30 * DAY_MS);
      const open = shift(system - HOUR);

      service.standBackUp();

      expect(refused(service, open)).toBe(false);
      passTo(system + 24 * HOUR + 1);
      expect(refused(service, open)).toBe(true);
    });

    it('goes back to running as before if no licence is held', () => {
      const service = boot();
      service.standDown();

      service.standBackUp();

      expect(service.status().state).toBe('NONE');
    });

    describe('with the clock not looked at while it was stood down', () => {
      /// Stood down long enough for the box to pass the licence's ceiling, the
      /// shift opened two hours ago, the box restarted with no read in between.
      function restartedLongAfter(): { box: LicenceService; open: { openedAt: Date } } {
        const service = blocked();
        service.standDown();
        system += 60 * DAY_MS;
        const open = shift(system - 2 * HOUR);
        return { box: restart(service), open };
      }

      it('gives a shift already open its 24 hours on NO_LICENCE', () => {
        const { box, open } = restartedLongAfter();

        box.standBackUp();

        expect(refused(box, open)).toBe(false);
        expect(refused(box, shift(system + 1))).toBe(true);
        passTo(system + 24 * HOUR);
        expect(refused(box, open)).toBe(false);
        passTo(system + 1);
        expect(refused(box, open)).toBe(true);
      });

      it('gives it them when a licence that changes nothing ends the stand-down', () => {
        const { box, open } = restartedLongAfter();

        expect(box.accept(JSON.parse(readFileSync(file(), 'utf8')), 'file')).toBe('UNCHANGED');

        expect(refused(box, open)).toBe(false);
      });

      it('remembers the time, so a clock wound back during it cannot undo a lapse', () => {
        const service = licensed();
        liveThrough(service, -29, -20);
        service.standDown();
        system = day(30);
        const box = restart(service);
        box.status();

        system = day(-20);
        box.standBackUp();

        expect(box.status().state).toBe('BLOCKED');
      });

      it('lets a licence from the cloud undo a wrong date picked up meanwhile', () => {
        const service = licensed();
        service.standDown();
        system = day(400);
        service.status();
        system = day(-20);

        service.accept(issuer.licence(BRANCH, system, day(10)), 'cloud');

        expect(service.status()).toMatchObject({ state: 'OK', daysLeft: 30 });
      });

      it('keeps the block start no later than trusted time under a clock far ahead', () => {
        const { box } = restartedLongAfter();
        system += 5 * 365 * DAY_MS;

        box.standBackUp();

        const started = Date.parse(JSON.parse(readFileSync(clockFile(), 'utf8')).blockedSince);
        system += 2 * DAY_MS;
        mono += 2 * DAY_MS;
        expect(started).toBeLessThanOrEqual(system);
        expect(refused(box, shift(started))).toBe(true);
      });
    });

    it('leaves a box that was not stood down alone', () => {
      const service = blocked();
      const open = shift(system - HOUR);

      service.standBackUp();

      expect(refused(service, open)).toBe(true);
    });

    it('does nothing on a box with no key', () => {
      delete process.env.LICENCE_PUBLIC_KEY;

      boot().standDown();

      expect(readdirSync(dir)).toEqual([]);
    });
  });

  it('tells nobody anything secret', () => {
    const service = licensed();

    expect(Object.keys(service.status()).sort()).toEqual(['daysLeft', 'state', 'validUntil']);
    expect(existsSync(file())).toBe(true);
  });
});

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

  /// A box in use: read every day, so highest seen climbs the way it does on
  /// a real till, rather than one test jumping straight to the end.
  function liveThrough(service: LicenceService, fromDay: number, toDay: number) {
    for (let n = fromDay; n <= toDay; n++) {
      system = day(n);
      service.status();
    }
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
        // A mistyped year on a paying cafe. The date is past anything the
        // licence could mean, so it counts while it lasts and is not remembered.
        const service = licensed();
        liveThrough(service, -29, -25);

        system = day(365);
        expect(service.status().state).toBe('BLOCKED');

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

      it('recovers on a fresh licence when the mistake was within the ladder', () => {
        // Ahead by few enough days to look like real time, so it is believed
        // and remembered, and putting the date right is not enough.
        const service = licensed();
        system = day(22);
        expect(service.status().state).toBe('BLOCKED');
        system = day(-24);
        expect(service.status().state).toBe('BLOCKED');

        const fresh = issuer.licence(BRANCH, day(-24), day(6));
        service.accept(fresh, 'cloud');

        expect(service.status()).toMatchObject({ state: 'OK', daysLeft: 30 });
      });

      it('recovers on a fresh licence even if that licence is too short to keep', () => {
        const service = licensed();
        system = day(22);
        service.status();
        system = day(-24);

        const short = issuer.licence(BRANCH, day(-24), validUntil - DAY_MS);

        expect(service.accept(short, 'cloud')).toBe('SHORTER');
        expect(service.status().state).toBe('OK');
      });

      it('recovers on a licence imported by hand as well', () => {
        const service = licensed();
        system = day(22);
        service.status();
        system = day(-24);

        service.accept(issuer.licence(BRANCH, day(-25), day(6)), 'file');

        expect(service.status().state).toBe('OK');
      });

      it('recovers on a fresh cloud licence even with the clock still wrong', () => {
        const service = licensed();
        system = day(3650);
        expect(service.status().state).toBe('BLOCKED');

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

        expect(boot().status()).toMatchObject({ state: 'OK', daysLeft: 20 });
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

        expect(service.status().state).toBe('BLOCKED');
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

      system = firstMoment + 8 * HOUR;

      expect(service.status().state).toBe('BLOCKED');
      expect(refused(service, open)).toBe(false);
    });

    it('closes for a shift opened after it', () => {
      const service = licensed();
      liveThrough(service, -5, 21);

      system = firstMoment + 8 * HOUR;

      expect(refused(service, shift(firstMoment))).toBe(true);
    });

    it('gives that shift 24 hours and not a moment more', () => {
      const service = licensed();
      liveThrough(service, -5, 21);
      const open = shift(day(21) - HOUR);

      system = day(21) + 24 * HOUR;
      expect(refused(service, open)).toBe(false);

      system += 1;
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
      const service = licensed();
      liveThrough(service, -5, 21);
      const ancient = shift(day(-5));

      system = day(23);

      expect(refused(service, ancient)).toBe(true);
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

        system += 24 * HOUR;
        expect(refused(service, open)).toBe(false);

        system += 1;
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
        message: expect.stringContaining('Contact Zakazet'),
      });
    });
  });

  it('tells nobody anything secret', () => {
    const service = licensed();

    expect(Object.keys(service.status()).sort()).toEqual(['daysLeft', 'state', 'validUntil']);
    expect(existsSync(file())).toBe(true);
  });
});

import { bookingSlotProblem, evaluateOpen, hoursProblem, HoursRow } from './opening-hours';

const TZ = 'Asia/Ashgabat'; // UTC+5, no DST

/** A Date that is `hhmm` local time in Ashgabat on a given weekday. */
function at(dayIso: string, hhmm: string): Date {
  // Ashgabat is UTC+5 year-round, so local 09:00 == 04:00Z.
  const [h, m] = hhmm.split(':').map(Number);
  const utcH = h - 5;
  const d = new Date(`${dayIso}T00:00:00.000Z`);
  d.setUTCHours(utcH, m, 0, 0);
  return d;
}

const day = (weekday: number, opensAt: string, closesAt: string, isClosed = false): HoursRow => ({
  weekday,
  opensAt,
  closesAt,
  isClosed,
});

// 2026-08-10 is a Monday (weekday 1).
const MON = '2026-08-10';
const TUE = '2026-08-11';
const SUN = '2026-08-09';

describe('evaluateOpen', () => {
  it('treats a branch with no hours configured as always open', () => {
    expect(evaluateOpen([], at(MON, '03:00'), TZ).isOpen).toBe(true);
  });

  it('is open inside a normal daytime shift', () => {
    const rows = [day(1, '09:00', '22:00')];
    const state = evaluateOpen(rows, at(MON, '12:30'), TZ);
    expect(state.isOpen).toBe(true);
    expect(state.closesAt).toBe('22:00');
  });

  it('is closed before opening, and reports when it opens', () => {
    const rows = [day(1, '09:00', '22:00')];
    const state = evaluateOpen(rows, at(MON, '08:59'), TZ);
    expect(state.isOpen).toBe(false);
    expect(state.opensAt).toBe('09:00');
  });

  it('is closed exactly at closing time', () => {
    const rows = [day(1, '09:00', '22:00')];
    expect(evaluateOpen(rows, at(MON, '22:00'), TZ).isOpen).toBe(false);
  });

  it('is open exactly at opening time', () => {
    const rows = [day(1, '09:00', '22:00')];
    expect(evaluateOpen(rows, at(MON, '09:00'), TZ).isOpen).toBe(true);
  });

  it('honours an explicit closed day', () => {
    const rows = [day(1, '09:00', '22:00', true), day(2, '09:00', '22:00')];
    const state = evaluateOpen(rows, at(MON, '12:00'), TZ);
    expect(state.isOpen).toBe(false);
    expect(state.opensAt).toBe('09:00'); // next open day (Tuesday)
  });

  describe('overnight shifts (18:00 → 02:00)', () => {
    const rows = [day(1, '18:00', '02:00'), day(0, '18:00', '02:00')];

    it('is open late on the same evening', () => {
      expect(evaluateOpen(rows, at(MON, '23:30'), TZ).isOpen).toBe(true);
    });

    it('is open after midnight, inside yesterday\'s shift', () => {
      // 01:00 Tuesday still belongs to Monday's 18:00–02:00 shift
      const state = evaluateOpen(rows, at(TUE, '01:00'), TZ);
      expect(state.isOpen).toBe(true);
      expect(state.closesAt).toBe('02:00');
    });

    it('is closed after the overnight shift ends', () => {
      expect(evaluateOpen(rows, at(TUE, '02:30'), TZ).isOpen).toBe(false);
    });

    it('is closed in the afternoon gap before it reopens', () => {
      const state = evaluateOpen(rows, at(MON, '15:00'), TZ);
      expect(state.isOpen).toBe(false);
      expect(state.opensAt).toBe('18:00');
    });

    it('sunday night spills correctly into monday morning', () => {
      expect(evaluateOpen(rows, at(MON, '01:00'), TZ).isOpen).toBe(true);
    });
  });

  it('ignores malformed time strings rather than crashing', () => {
    const rows = [day(1, 'not-a-time', '22:00')];
    expect(() => evaluateOpen(rows, at(MON, '12:00'), TZ)).not.toThrow();
    expect(evaluateOpen(rows, at(MON, '12:00'), TZ).isOpen).toBe(false);
  });

  it('respects the branch timezone, not the server clock', () => {
    const rows = [day(1, '09:00', '22:00')];
    // 06:00Z on Monday is 11:00 in Ashgabat (open) but 06:00 in London (closed).
    const instant = new Date(`${MON}T06:00:00.000Z`);
    expect(evaluateOpen(rows, instant, 'Asia/Ashgabat').isOpen).toBe(true);
    expect(evaluateOpen(rows, instant, 'Europe/London').isOpen).toBe(false);
  });

  it('handles Sunday as weekday 0', () => {
    const rows = [day(0, '10:00', '20:00')];
    expect(evaluateOpen(rows, at(SUN, '12:00'), TZ).isOpen).toBe(true);
  });
});

describe('bookingSlotProblem (W-113 / A-31)', () => {
  const week = [0, 1, 2, 3, 4, 5, 6].map((d) => day(d, '11:00', '23:00'));

  it('allows a booking well inside opening hours', () => {
    expect(bookingSlotProblem(week, at(MON, '19:00'), TZ)).toBeNull();
  });

  it('refuses 01:00 when the restaurant is open 11:00–23:00, naming the opening time', () => {
    expect(bookingSlotProblem(week, at(MON, '01:00'), TZ)).toMatch(/closed.*11:00/);
  });

  it('refuses 00:30 and 23:00 (the two slots found in production)', () => {
    expect(bookingSlotProblem(week, at(TUE, '00:30'), TZ)).not.toBeNull();
    expect(bookingSlotProblem(week, at(MON, '23:00'), TZ)).not.toBeNull();
  });

  it('refuses a booking inside the last-seating window before closing', () => {
    expect(bookingSlotProblem(week, at(MON, '22:40'), TZ)).toMatch(/Last booking/);
    expect(bookingSlotProblem(week, at(MON, '22:30'), TZ)).toBeNull();
  });

  it('handles an overnight shift (18:00–02:00)', () => {
    const night = [day(1, '18:00', '02:00')];
    expect(bookingSlotProblem(night, at(MON, '23:30'), TZ)).toBeNull();
    expect(bookingSlotProblem(night, at(TUE, '01:00'), TZ)).toBeNull();
    expect(bookingSlotProblem(night, at(TUE, '01:45'), TZ)).toMatch(/Last booking/);
  });

  it('does not guess when no hours are configured', () => {
    expect(bookingSlotProblem([], at(MON, '03:00'), TZ)).toBeNull();
  });

  it('refuses a day marked closed', () => {
    const closedSunday = [day(0, '11:00', '23:00', true), day(1, '11:00', '23:00')];
    expect(bookingSlotProblem(closedSunday, at(SUN, '13:00'), TZ)).not.toBeNull();
  });
});

/** A-20: special dates override the weekly pattern for their own day. */
describe('special days', () => {
  const { evaluateOpen, bookingSlotProblem, sanitizeSpecialDays } = require('./opening-hours');
  const week = [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, opensAt: '10:00', closesAt: '22:00', isClosed: false }));
  // 2026-10-27 is a Tuesday; 12:00 Ashgabat = 07:00 UTC.
  const noonTue = new Date('2026-10-27T07:00:00Z');

  it('closes on a holiday and says when it next opens', () => {
    const r = evaluateOpen(week, noonTue, 'Asia/Ashgabat', [{ date: '2026-10-27', closed: true, note: 'Garaşsyzlyk' }]);
    expect(r).toEqual({ isOpen: false, closesAt: null, opensAt: '10:00' });
  });

  it('uses custom hours for that date only', () => {
    const special = [{ date: '2026-10-27', closed: false, opensAt: '14:00', closesAt: '18:00' }];
    expect(evaluateOpen(week, noonTue, 'Asia/Ashgabat', special).isOpen).toBe(false);
    expect(evaluateOpen(week, new Date('2026-10-27T10:00:00Z'), 'Asia/Ashgabat', special)).toEqual({ isOpen: true, closesAt: '18:00', opensAt: null });
    // The next day is back to normal.
    expect(evaluateOpen(week, new Date('2026-10-28T07:00:00Z'), 'Asia/Ashgabat', special).isOpen).toBe(true);
  });

  it("carries a special date's overnight shift into the next morning", () => {
    const special = [{ date: '2026-10-27', closed: false, opensAt: '20:00', closesAt: '03:00' }];
    // 02:00 Ashgabat on 28 Oct = 21:00 UTC on 27 Oct.
    expect(evaluateOpen(week, new Date('2026-10-27T21:00:00Z'), 'Asia/Ashgabat', special)).toEqual({ isOpen: true, closesAt: '03:00', opensAt: null });
  });

  it('refuses bookings on a closed date with the reason, and honours the last-seating setting', () => {
    const closed = [{ date: '2026-10-27', closed: true, note: 'Baýramçylyk' }];
    expect(bookingSlotProblem(week, noonTue, 'Asia/Ashgabat', 30, closed)).toBe('The restaurant is closed that day (Baýramçylyk)');
    // 21:15 local: fine with a 30-min rule? No — 21:44 still open, so allowed; with 60 min it isn't.
    const at2115 = new Date('2026-10-28T16:15:00Z');
    expect(bookingSlotProblem(week, at2115, 'Asia/Ashgabat', 30)).toBeNull();
    expect(bookingSlotProblem(week, at2115, 'Asia/Ashgabat', 60)).toMatch(/60 minutes before closing/);
  });

  it('sanitizes: drops junk, keeps one entry per date, sorts', () => {
    expect(
      sanitizeSpecialDays([
        { date: '2026-12-31', closed: true },
        { date: 'nope', closed: true },
        { date: '2026-10-27', closed: false, opensAt: '14:00', closesAt: '14:00' },
        { date: '2026-10-27', closed: false, opensAt: '14:00', closesAt: '18:00', note: ' short day ' },
      ]),
    ).toEqual([
      { date: '2026-10-27', closed: false, opensAt: '14:00', closesAt: '18:00', note: 'short day' },
      { date: '2026-12-31', closed: true, note: null },
    ]);
  });
});

describe('several ranges a day (A-18)', () => {
  // Monday: lunch 11:00–15:00, dinner 18:00–02:00 (past midnight).
  const split = [day(1, '11:00', '15:00'), day(1, '18:00', '02:00'), day(2, '11:00', '23:00')];

  it('is open in either range and closed in the break, saying when it reopens', () => {
    expect(evaluateOpen(split, at(MON, '12:00'), TZ)).toEqual({ isOpen: true, closesAt: '15:00', opensAt: null });
    expect(evaluateOpen(split, at(MON, '16:30'), TZ)).toEqual({ isOpen: false, closesAt: null, opensAt: '18:00' });
    expect(evaluateOpen(split, at(MON, '20:00'), TZ)).toEqual({ isOpen: true, closesAt: '02:00', opensAt: null });
  });

  it("carries the evening range past midnight into Tuesday's early hours", () => {
    expect(evaluateOpen(split, at(TUE, '01:30'), TZ).isOpen).toBe(true);
    expect(evaluateOpen(split, at(TUE, '03:00'), TZ)).toEqual({ isOpen: false, closesAt: null, opensAt: '11:00' });
  });

  it('refuses a booking in the break', () => {
    expect(bookingSlotProblem(split, at(MON, '16:00'), TZ)).toMatch(/opens at 18:00/);
    expect(bookingSlotProblem(split, at(MON, '19:00'), TZ)).toBeNull();
  });

  it('validates a week before it is saved', () => {
    expect(hoursProblem(split)).toBeNull();
    expect(hoursProblem([day(1, '11:00', '15:00'), day(1, '14:00', '20:00')])).toMatch(/overlap/);
    expect(hoursProblem([day(1, '11:00', '11:00')])).toMatch(/different/);
    expect(hoursProblem([day(1, '08:00', '09:00'), day(1, '10:00', '11:00'), day(1, '12:00', '13:00'), day(1, '14:00', '15:00')])).toMatch(/three/);
    expect(hoursProblem([day(1, '20:00', '04:00'), day(2, '03:00', '12:00')])).toMatch(/next day/);
    expect(hoursProblem([day(1, '00:00', '00:00', true), day(1, '11:00', '15:00')])).toMatch(/closed day/);
  });
});

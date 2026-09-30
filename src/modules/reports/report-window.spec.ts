import { windowFor } from './report-window';

/// 30 September 2026, 02:30 UTC — which is 07:30 in Ashgabat, and still the
/// 29th in New York. A moment chosen so the three zones disagree about which
/// day it is, because that disagreement is the whole bug.
const now = new Date('2026-09-30T02:30:00Z');

describe('windowFor', () => {
  it("today starts at the cafe's midnight, not the server's", () => {
    const ashgabat = windowFor('today', 'Asia/Ashgabat', now);
    // 00:00 on the 30th in +05 is 19:00 on the 29th in UTC.
    expect(ashgabat.from.toISOString()).toBe('2026-09-29T19:00:00.000Z');

    const utc = windowFor('today', 'UTC', now);
    expect(utc.from.toISOString()).toBe('2026-09-30T00:00:00.000Z');

    // Still the 29th there, so its day began a further five hours earlier.
    const newYork = windowFor('today', 'America/New_York', now);
    expect(newYork.from.toISOString()).toBe('2026-09-29T04:00:00.000Z');
  });

  it('the window always ends now', () => {
    // A report cannot cover an hour that has not happened yet.
    for (const period of ['today', 'week', 'month'] as const) {
      expect(windowFor(period, 'Asia/Ashgabat', now).to).toEqual(now);
    }
  });

  it('a week is this day and the six before it', () => {
    const week = windowFor('week', 'Asia/Ashgabat', now);
    expect(week.from.toISOString()).toBe('2026-09-23T19:00:00.000Z');
  });

  it('a month is this day and the twenty-nine before it', () => {
    const month = windowFor('month', 'Asia/Ashgabat', now);
    expect(month.from.toISOString()).toBe('2026-08-31T19:00:00.000Z');
  });

  it('a zone that changes its clocks keeps its own midnight', () => {
    // Berlin leaves summer time on 25 October 2026. A day counted in fixed
    // 24-hour steps would drift an hour across that boundary; counted in days
    // it does not.
    const afterTheChange = new Date('2026-10-26T10:00:00Z');
    const week = windowFor('week', 'Europe/Berlin', afterTheChange);
    // 20 October, midnight in +02 (summer time still on then).
    expect(week.from.toISOString()).toBe('2026-10-19T22:00:00.000Z');
    const today = windowFor('today', 'Europe/Berlin', afterTheChange);
    // 26 October, midnight in +01 (winter time).
    expect(today.from.toISOString()).toBe('2026-10-25T23:00:00.000Z');
  });
});

import { clampSharePercent, startOfDayIn, takeHome, waiterShare } from './waiter-share';

describe('waiter share of the service charge (#172)', () => {
  it('is the same formula as the server', () => {
    // Те же числа, что в waiter-bonus.spec.ts сервера.
    expect(waiterShare(1000, 30)).toBe(300);
    expect(waiterShare(123.45, 30)).toBe(37.04);
    expect(waiterShare(12.345, 100)).toBe(12.35);
    expect(waiterShare(99.99, 15)).toBe(15);
    expect(waiterShare(1000, 0)).toBe(0);
    expect(waiterShare(-50, 30)).toBe(0);
  });

  it('keeps the percent within 0–100', () => {
    expect(clampSharePercent(150)).toBe(100);
    expect(clampSharePercent(-5)).toBe(0);
    expect(clampSharePercent(null)).toBe(0);
  });

  it('shows the whole charge while the restaurant has set no percent', () => {
    expect(takeHome(123.45, 0)).toBe(123.45);
    expect(takeHome(123.45, undefined)).toBe(123.45);
    expect(takeHome(123.45, 30)).toBe(37.04);
    expect(takeHome(123.45, 100)).toBe(123.45);
    expect(takeHome(0, 30)).toBe(0);
  });
});

describe('startOfDayIn (#172 «today»)', () => {
  it('is the branch midnight, not the process one', () => {
    // 01:30 on the 21st in Ashgabat is still the 20th in UTC.
    expect(startOfDayIn('Asia/Ashgabat', new Date('2026-11-20T20:30:00Z')).toISOString()).toBe('2026-11-20T19:00:00.000Z');
    expect(startOfDayIn('Asia/Ashgabat', new Date('2026-11-20T18:59:00Z')).toISOString()).toBe('2026-11-19T19:00:00.000Z');
    expect(startOfDayIn('UTC', new Date('2026-11-20T20:30:00Z')).toISOString()).toBe('2026-11-20T00:00:00.000Z');
  });
});

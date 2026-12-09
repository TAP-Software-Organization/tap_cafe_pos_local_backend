import {
  addMonths,
  allocateToDays,
  dayOfMonth,
  daysInMonth,
  isRealDate,
  isRealMonth,
  lastDayOf,
  monthOf,
  monthsBetween,
  monthsToGenerate,
  todayIn,
} from './months';
import { ProfitService } from './profit.service';

describe('months', () => {
  it('reads and steps months', () => {
    expect(monthOf('2026-12-28')).toBe('2026-12-01');
    expect(monthOf('2026-12')).toBe('2026-12-01');
    expect(addMonths('2026-12-01', 1)).toBe('2027-01-01');
    expect(addMonths('2026-01-01', -1)).toBe('2025-12-01');
    expect(addMonths('2026-01-01', -13)).toBe('2024-12-01');
    expect(daysInMonth('2028-02-01')).toBe(29);
    expect(daysInMonth('2027-02-01')).toBe(28);
    expect(lastDayOf('2026-11-01')).toBe('2026-11-30');
    expect(dayOfMonth('2027-02-01', 31)).toBe('2027-02-28');
    expect(dayOfMonth('2026-12-01', 5)).toBe('2026-12-05');
    expect(monthsBetween('2026-11-15', '2027-01-02')).toEqual(['2026-11-01', '2026-12-01', '2027-01-01']);
  });

  it('refuses dates the calendar does not have', () => {
    expect(isRealDate('2026-02-30')).toBe(false);
    expect(isRealDate('2026-2-3')).toBe(false);
    expect(isRealDate('2026-12-31')).toBe(true);
    expect(isRealMonth('2026-13')).toBe(false);
    expect(isRealMonth('2026-12')).toBe(true);
  });

  it('today is the cafe’s date, not UTC’s', () => {
    // 20:30 UTC on the 31st is 01:30 on the 1st in Ashgabat.
    expect(todayIn('Asia/Ashgabat', new Date('2026-12-31T20:30:00Z'))).toBe('2027-01-01');
  });
});

describe('allocateToDays', () => {
  it('spreads an accrual expense over its month, to the tetri', () => {
    const days = allocateToDays({ amountCents: 1_500_000, periodMonth: '2026-12-01', paidOn: '2026-11-28', accrual: true });
    expect(days.size).toBe(31);
    expect([...days.values()].reduce((s, v) => s + v, 0)).toBe(1_500_000);
    // 15 000 m. / 31 = 483.87…: the first 3 days carry the spare tetri.
    expect(days.get('2026-12-01')).toBe(48388);
    expect(days.get('2026-12-04')).toBe(48387);
    expect(days.has('2026-11-28')).toBe(false);
  });

  it('puts anything else on the day it was paid', () => {
    const days = allocateToDays({ amountCents: 20_000, periodMonth: '2026-12-01', paidOn: '2026-12-05', accrual: false });
    expect([...days]).toEqual([['2026-12-05', 20_000]]);
  });

  it('a bill paid in another month lands on the first day of its own month', () => {
    const days = allocateToDays({ amountCents: 20_000, periodMonth: '2026-11-01', paidOn: '2026-12-03', accrual: false });
    expect([...days]).toEqual([['2026-11-01', 20_000]]);
  });
});

describe('monthsToGenerate', () => {
  it('from the start to this month, never a future one', () => {
    expect(monthsToGenerate({ startMonth: '2026-10-01', endMonth: null, generatedThrough: null }, '2026-12-01')).toEqual([
      '2026-10-01',
      '2026-11-01',
      '2026-12-01',
    ]);
    expect(monthsToGenerate({ startMonth: '2027-01-01', endMonth: null, generatedThrough: null }, '2026-12-01')).toEqual([]);
  });

  it('picks up after the month last looked at, and stops at the end month', () => {
    expect(monthsToGenerate({ startMonth: '2026-01-01', endMonth: null, generatedThrough: '2026-11-01' }, '2026-12-01')).toEqual(['2026-12-01']);
    expect(monthsToGenerate({ startMonth: '2026-01-01', endMonth: null, generatedThrough: '2026-12-01' }, '2026-12-01')).toEqual([]);
    expect(monthsToGenerate({ startMonth: '2026-09-01', endMonth: '2026-10-01', generatedThrough: null }, '2026-12-01')).toEqual([
      '2026-09-01',
      '2026-10-01',
    ]);
  });
});

describe('ProfitService.range', () => {
  const now = new Date('2026-12-08T09:00:00Z');

  it('days default to this month so far', () => {
    expect(ProfitService.range('day', 'Asia/Ashgabat', undefined, undefined, now)).toEqual({ from: '2026-12-01', to: '2026-12-08' });
  });

  it('months are whole months, from January by default', () => {
    expect(ProfitService.range('month', 'Asia/Ashgabat', undefined, undefined, now)).toEqual({ from: '2026-01-01', to: '2026-12-31' });
    expect(ProfitService.range('month', 'Asia/Ashgabat', '2026-11', '2026-12-08', now)).toEqual({ from: '2026-11-01', to: '2026-12-31' });
  });

  it('refuses bad input and too long a range', () => {
    expect(() => ProfitService.range('day', 'Asia/Ashgabat', '2026-12', undefined, now)).toThrow('YYYY-MM-DD');
    expect(() => ProfitService.range('day', 'Asia/Ashgabat', '2026-12-09', '2026-12-01', now)).toThrow('starts after');
    expect(() => ProfitService.range('day', 'Asia/Ashgabat', '2025-01-01', '2026-12-01', now)).toThrow('At most');
    expect(() => ProfitService.range('month', 'Asia/Ashgabat', '2024-01', '2026-12', now)).toThrow('At most');
  });
});

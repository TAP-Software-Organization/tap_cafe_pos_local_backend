import { accrue, piecesOf, settle, type Rate } from './payroll';

const rate = (id: string, kind: Rate['kind'], amount: number, effectiveFrom: string): Rate => ({ id, kind, amountCents: Math.round(amount * 100), effectiveFrom });

describe('payroll arithmetic', () => {
  it('a monthly rate in force all month is the amount exactly', () => {
    const r = accrue([rate('a', 'MONTHLY', 3000, '2026-10-15')], '2026-12-01', {});
    expect(r.accruedCents).toBe(300_000);
    expect(r.pieces).toEqual([expect.objectContaining({ from: '2026-12-01', to: '2026-12-31', days: 31 })]);
  });

  it('a raise on the 11th: ten days at the old rate, 21 at the new', () => {
    const r = accrue([rate('a', 'MONTHLY', 3100, '2026-11-01'), rate('b', 'MONTHLY', 4650, '2026-12-11')], '2026-12-01', {});
    expect(r.pieces.map((p) => [p.rateId, p.from, p.to, p.days, p.accruedCents])).toEqual([
      ['a', '2026-12-01', '2026-12-10', 10, 100_000],
      ['b', '2026-12-11', '2026-12-31', 21, 315_000],
    ]);
    expect(r.accruedCents).toBe(415_000);
  });

  it('starts mid-month and stops with NONE: only the days in between', () => {
    // February 2027 has 28 days: 3000 × 14 / 28 = 1500.
    const r = accrue([rate('a', 'MONTHLY', 3000, '2027-02-08'), rate('n', 'NONE', 0, '2027-02-22')], '2027-02-01', {});
    expect(r.pieces.map((p) => [p.kind, p.days, p.accruedCents])).toEqual([
      ['MONTHLY', 14, 150_000],
      ['NONE', 7, 0],
    ]);
    expect(r.accruedCents).toBe(150_000);
  });

  it('rounds a pro-rated month once, to the tetri', () => {
    // 3000 × 15 / 31 = 1451.6129…
    const r = accrue([rate('a', 'MONTHLY', 3000, '2026-12-01'), rate('n', 'NONE', 0, '2026-12-16')], '2026-12-01', {});
    expect(r.accruedCents).toBe(145_161);
  });

  it('hourly: the minutes of the days each rate covers', () => {
    const days = { '2026-12-02': 480, '2026-12-03': 270, '2026-12-20': 90, '2026-11-30': 600 };
    const r = accrue([rate('a', 'HOURLY', 20, '2026-12-01'), rate('b', 'HOURLY', 25.5, '2026-12-15')], '2026-12-01', days);
    expect(r.pieces.map((p) => [p.minutes, p.accruedCents])).toEqual([
      [750, 25_000], // 12.5 h × 20
      [90, 3_825], // 1.5 h × 25.50
    ]);
    // November's day is not December's.
    expect(r.minutes).toBe(840);
  });

  it('nothing before the first rate, nothing for a rate set for later', () => {
    expect(piecesOf([rate('a', 'MONTHLY', 100, '2027-01-01')], '2026-12-01')).toEqual([]);
    const r = accrue([rate('a', 'HOURLY', 10, '2026-12-10')], '2026-12-01', { '2026-12-05': 600, '2026-12-10': 60 });
    expect(r.accruedCents).toBe(1_000);
    expect(r.minutes).toBe(660);
  });

  it('settles: accrued + bonus − deduction − advances − paid', () => {
    expect(settle({ accruedCents: 415_000, bonusCents: 25_000, deductionCents: 5_000, advanceCents: 60_000, paidCents: 100_000 })).toMatchObject({
      dueCents: 435_000,
      leftCents: 275_000,
    });
    // Paid more than earned: shown as it is, not carried.
    expect(settle({ accruedCents: 0, bonusCents: 0, deductionCents: 0, advanceCents: 500, paidCents: 0 }).leftCents).toBe(-500);
  });
});

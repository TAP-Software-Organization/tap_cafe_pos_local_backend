import { tradingDayStart } from './trading-day';

describe('начало кассового дня', () => {
  const at = (iso: string, min?: number | null) => tradingDayStart(new Date(iso), 'Asia/Ashgabat', min).toISOString();

  it('без настройки — полночь филиала', () => {
    expect(at('2026-12-20T20:00:00Z')).toBe('2026-12-20T19:00:00.000Z'); // 01:00 21-го
    expect(at('2026-12-20T20:00:00Z', null)).toBe('2026-12-20T19:00:00.000Z');
  });

  it('день с пяти утра: в час ночи идёт ещё вчерашний', () => {
    expect(at('2026-12-20T20:00:00Z', 300)).toBe('2026-12-20T00:00:00.000Z'); // 05:00 20-го
    expect(at('2026-12-21T00:30:00Z', 300)).toBe('2026-12-21T00:00:00.000Z'); // 05:30 21-го
  });
});

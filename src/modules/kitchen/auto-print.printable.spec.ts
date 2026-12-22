import { printableLine } from './auto-print.service';

/// Какую не вышедшую строку бокс ещё печатает (Lounge Bar, 22 дек 2026).
describe('printableLine', () => {
  const now = Date.parse('2026-12-22T12:00:00Z');
  const h = (n: number) => new Date(now - n * 3_600_000);
  const line = (over: Partial<Parameters<typeof printableLine>[0]> = {}) => ({
    printedAt: null, lockedAt: h(1), cancelledAt: null, kitchenStatus: 'PENDING', createdAt: h(1), ...over,
  });

  it('свежая строка печатается', () => expect(printableLine(line(), {}, now)).toBe(true));
  it('старше шести часов — нет', () => expect(printableLine(line({ createdAt: h(7) }), {}, now)).toBe(false));
  it('повар уже взялся — нет', () => expect(printableLine(line({ kitchenStatus: 'COOKING' }), {}, now)).toBe(false));
  it('напечатанная, непринятая и снятая — нет', () => {
    expect(printableLine(line({ printedAt: h(1) }), {}, now)).toBe(false);
    expect(printableLine(line({ lockedAt: null }), {}, now)).toBe(false);
    expect(printableLine(line({ cancelledAt: h(1) }), {}, now)).toBe(false);
  });
  it('предзаказ, заведённый позавчера на сегодня, печатается', () => {
    expect(printableLine(line({ createdAt: h(48) }), { scheduledFor: new Date(now + 20 * 60_000) }, now)).toBe(true);
  });
  it('окно двигает KITCHEN_REPRINT_HOURS', () => {
    process.env.KITCHEN_REPRINT_HOURS = '12';
    try { expect(printableLine(line({ createdAt: h(7) }), {}, now)).toBe(true); } finally { delete process.env.KITCHEN_REPRINT_HOURS; }
  });
});

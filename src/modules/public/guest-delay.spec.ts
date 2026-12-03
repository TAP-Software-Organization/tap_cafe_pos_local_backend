import { delayPercentOf, guestEta, guestMinutes, isStaffClient, prepFromOldCashier, withGuestPrep } from './guest-delay';

describe('guest delay (#170)', () => {
  it('leaves time alone at 0 %', () => {
    expect(guestMinutes(20, 0)).toBe(20);
    expect(guestMinutes(7, 0)).toBe(7);
    expect(guestMinutes(7, null)).toBe(7);
    expect(guestMinutes(null, 50)).toBeNull();
    expect(guestMinutes(undefined, 50)).toBeUndefined();
  });

  it('multiplies and rounds up to 5 minutes', () => {
    expect(guestMinutes(20, 50)).toBe(30);
    expect(guestMinutes(20, 25)).toBe(25);
    expect(guestMinutes(20, 100)).toBe(40);
    expect(guestMinutes(7, 10)).toBe(10);
    expect(guestMinutes(20, 15)).toBe(25); // 23 → 25
    expect(guestMinutes(20, 1)).toBe(25); // 20.2 → 21 → 25
    expect(guestMinutes(40, 300)).toBe(160);
  });

  it('clamps the percent to 0–300', () => {
    expect(delayPercentOf(-5)).toBe(0);
    expect(delayPercentOf('abc')).toBe(0);
    expect(delayPercentOf(999)).toBe(300);
    expect(guestMinutes(10, 999)).toBe(40);
  });

  it('stretches what is left of a courier ETA', () => {
    const now = new Date('2026-11-29T12:00:00Z');
    const eta = new Date('2026-11-29T12:10:00Z');
    expect(guestEta(eta, 50, now)!.toISOString()).toBe('2026-11-29T12:15:00.000Z');
    expect(guestEta(eta, 0, now)).toBe(eta);
    expect(guestEta(null, 50, now)).toBeNull();
    const past = new Date('2026-11-29T11:59:00Z');
    expect(guestEta(past, 50, now)).toBe(past);
    // Последние минуты не округляются до 5: 2 мин × 1.5 = 3 мин.
    const near = new Date('2026-11-29T12:02:00Z');
    expect(guestEta(near, 50, now)!.toISOString()).toBe('2026-11-29T12:03:00.000Z');
  });

  it('pads every prepMinutes in a tablet response once, without touching the source', () => {
    const dish = { id: 'd1', prepMinutes: 20, price: { toString: () => '10' } };
    Object.setPrototypeOf(dish.price, { decimal: true });
    const catalog = {
      dishes: [dish],
      categories: [{ id: 'c1', dishes: [dish] }, { id: 'c2', dishes: [dish] }],
      combos: [{ id: 'k1', slots: [{ options: [{ dish: { id: 'd2', prepMinutes: 7 } }] }] }],
      uncategorized: [{ id: 'd3', prepMinutes: null }],
    };
    const out = withGuestPrep(catalog, 50);
    expect(out.dishes[0].prepMinutes).toBe(30);
    expect(out.categories[0].dishes[0].prepMinutes).toBe(30);
    expect(out.categories[1].dishes[0].prepMinutes).toBe(30);
    expect(out.combos[0].slots[0].options[0].dish.prepMinutes).toBe(15);
    expect(out.uncategorized[0].prepMinutes).toBeNull();
    expect(out.dishes[0].price).toBe(dish.price);
    expect(dish.prepMinutes).toBe(20);
    expect(withGuestPrep(catalog, 0)).toBe(catalog);
  });

  it('knows the cashier by its header', () => {
    expect(isStaffClient('cashier')).toBe(true);
    expect(isStaffClient(' Cashier ')).toBe(true);
    expect(isStaffClient(undefined)).toBe(false);
    expect(isStaffClient('tablet')).toBe(false);
  });

  it('an old cashier sending the padded time back leaves the dish as it was', () => {
    // 50 %: хранится 20, старая касса видела 30 и прислала 30 — остаётся 20,
    // и сохранять можно сколько угодно раз: 20 так и остаётся 20.
    expect(prepFromOldCashier(30, 20, 50)).toBe(20);
    expect(prepFromOldCashier(prepFromOldCashier(30, 20, 50)!, 20, 50)).toBe(20);
    // Любое другое число — правка, берётся как есть.
    expect(prepFromOldCashier(25, 20, 50)).toBe(25);
    expect(prepFromOldCashier(20, 20, 50)).toBe(20);
    // Без запаса нечего распознавать.
    expect(prepFromOldCashier(30, 20, 0)).toBe(30);
    expect(prepFromOldCashier(30, null, 50)).toBe(30);
    expect(prepFromOldCashier(undefined, 20, 50)).toBeUndefined();
  });
});

import { Prisma } from '@prisma/client';
import {
  computeAppliedPromotions,
  EnginePromotion,
  PromoLine,
  unmetPromotions,
} from './promotion-engine';

/// A promotion aimed at a category, and an order that is not entirely made of
/// that category — which is what most orders are.
const D = (n: string) => new Prisma.Decimal(n);

const BREAKFAST = 'cat-breakfast';
const DRINKS = 'cat-drinks';

const promo = (over: Partial<EnginePromotion> = {}): EnginePromotion => ({
  id: 'p1',
  nameEn: '10% breakfast',
  type: 'PERCENT_OFF',
  scope: 'ITEMS',
  percent: D('10'),
  amount: null,
  maxDiscountAmount: null,
  maxRewardSets: null,
  startsAt: null,
  endsAt: null,
  daysOfWeek: [],
  timeFromMinutes: null,
  timeToMinutes: null,
  minOrderAmount: null,
  maxUses: null,
  priority: 0,
  isExclusive: false,
  targets: [
    {
      role: 'APPLIES',
      dishId: null,
      categoryId: BREAKFAST,
      comboId: null,
      quantity: 1,
      discountPercent: null,
    },
  ],
  ...over,
});

const line = (id: string, price: string, categories: string[], quantity = 1): PromoLine => ({
  itemId: id,
  itemType: 'DISH',
  dishId: `dish-${id}`,
  comboId: null,
  categoryIds: new Set(categories),
  unitPrice: D(price),
  quantity,
});

const apply = (lines: PromoLine[], promotions: EnginePromotion[]) => {
  const subtotal = lines.reduce(
    (sum, l) => sum.add(l.unitPrice.mul(l.quantity)),
    new Prisma.Decimal(0),
  );
  return computeAppliedPromotions({
    now: new Date('2026-10-07T12:00:00'),
    subtotal,
    lines,
    promotions,
    usageByPromotion: new Map(),
  });
};

const amounts = (lines: PromoLine[], promotions: EnginePromotion[]) =>
  apply(lines, promotions).map((a) => [a.nameSnapshot, a.discountAmount.toFixed(2)]);

/// The name is snapshotted so that renaming a promotion next week does not
/// rewrite a bill printed this week. It used to snapshot one name of the
/// three, always the English one, which is why a Russian receipt said
/// "10% breakfast".
describe('the name a promotion leaves on the bill', () => {
  it('snapshots every language the promotion had', () => {
    const [applied] = apply(
      [line('a', '100', [BREAKFAST])],
      [promo({ nameRu: '10% завтрак', nameTm: '10% ertirlik' })],
    );

    expect(applied.nameSnapshot).toBe('10% breakfast');
    expect(applied.nameRuSnapshot).toBe('10% завтрак');
    expect(applied.nameTmSnapshot).toBe('10% ertirlik');
  });

  it('records the ones it does not have as missing, not as empty', () => {
    // Null is what the bill reads as "fall back to English". An empty string
    // would print a blank line where the promotion's name belongs.
    const [applied] = apply([line('a', '100', [BREAKFAST])], [promo()]);

    expect(applied.nameRuSnapshot).toBeNull();
    expect(applied.nameTmSnapshot).toBeNull();
  });

  it('carries the languages onto an offer the basket has not earned yet', () => {
    // The guest tablet names these too — "36 more and you save 25" — so the
    // same three names have to reach it.
    const [unmet] = unmetPromotions({
      now: new Date('2026-10-07T12:00:00'),
      subtotal: D('100'),
      lines: [line('a', '100', [BREAKFAST])],
      promotions: [
        promo({
          scope: 'ORDER',
          minOrderAmount: D('200'),
          nameRu: '10% завтрак',
          nameTm: '10% ertirlik',
        }),
      ],
      usageByPromotion: new Map(),
    });

    expect(unmet.nameRuSnapshot).toBe('10% завтрак');
    expect(unmet.nameTmSnapshot).toBe('10% ertirlik');
  });
});

describe('a promotion on a category', () => {
  it('takes money off a dish in that category', () => {
    expect(amounts([line('a', '100', [BREAKFAST])], [promo()])).toEqual([
      ['10% breakfast', '10.00'],
    ]);
  });

  it('discounts only the dish it covers when the order holds others', () => {
    // The order a cafe actually takes: one dish from the promoted category,
    // one from outside it. 10% of 100, not of 150, and not nothing at all.
    expect(
      amounts(
        [line('a', '100', [BREAKFAST]), line('b', '50', [DRINKS])],
        [promo()],
      ),
    ).toEqual([['10% breakfast', '10.00']]);
  });

  it('is unbothered by a dish that belongs to no category', () => {
    expect(
      amounts([line('a', '100', [BREAKFAST]), line('b', '50', [])], [promo()]),
    ).toEqual([['10% breakfast', '10.00']]);
  });

  it('covers a dish filed under several categories', () => {
    expect(
      amounts([line('a', '100', [DRINKS, BREAKFAST])], [promo()]),
    ).toEqual([['10% breakfast', '10.00']]);
  });

  it('takes nothing off an order that touches the category at all', () => {
    expect(amounts([line('b', '50', [DRINKS])], [promo()])).toEqual([]);
  });

  it('counts every line of the category, not just the first', () => {
    expect(
      amounts(
        [
          line('a', '100', [BREAKFAST]),
          line('b', '50', [DRINKS]),
          line('c', '40', [BREAKFAST], 2),
        ],
        [promo()],
      ),
    ).toEqual([['10% breakfast', '18.00']]);
  });
});

/// What the basket is close to but has not earned. Without this the
/// commonest promotion in a cafe — "25 off from 200" — is invisible to the
/// guest it was written for: nothing says they are 36 short.
describe('a promotion within reach', () => {
  const orderPromo = (over: Partial<EnginePromotion> = {}) =>
    promo({
      id: 'order',
      nameEn: '-25 from 200',
      type: 'FIXED_OFF',
      scope: 'ORDER',
      percent: null,
      amount: D('25'),
      minOrderAmount: D('200'),
      targets: [],
      ...over,
    });

  const bxgy = (over: Partial<EnginePromotion> = {}) =>
    promo({
      id: 'bxgy',
      nameEn: 'Smoothie 2 + 1',
      type: 'BUY_X_GET_Y',
      percent: null,
      targets: [
        {
          role: 'BUY',
          dishId: 'dish-a',
          categoryId: null,
          comboId: null,
          quantity: 2,
          discountPercent: null,
        },
        {
          role: 'GET',
          dishId: 'dish-a',
          categoryId: null,
          comboId: null,
          quantity: 1,
          discountPercent: D('100'),
        },
      ],
      ...over,
    });

  const reach = (lines: PromoLine[], promotions: EnginePromotion[]) => {
    const subtotal = lines.reduce(
      (sum, l) => sum.add(l.unitPrice.mul(l.quantity)),
      new Prisma.Decimal(0),
    );
    return unmetPromotions({
      now: new Date('2026-10-07T12:00:00'),
      subtotal,
      lines,
      promotions,
      usageByPromotion: new Map(),
    });
  };

  it('says how much more money an order discount needs', () => {
    const near = reach([line('a', '164', [])], [orderPromo()]);

    expect(near).toEqual([
      expect.objectContaining({
        nameSnapshot: '-25 from 200',
        shortfallAmount: D('36'),
        minOrderAmount: D('200'),
      }),
    ]);
  });

  it('says nothing once it has been earned', () => {
    expect(reach([line('a', '212', [])], [orderPromo()])).toEqual([]);
  });

  it('says how many more units a buy-two-get-one needs', () => {
    const near = reach([line('a', '28', [], 2)], [bxgy()]);

    expect(near).toEqual([
      expect.objectContaining({ shortfallUnits: 1, rewardUnits: 1 }),
    ]);
  });

  it('counts towards the next reward once one is earned', () => {
    // Three in the basket is one set: two bought, one free. The next set
    // costs three more.
    expect(reach([line('a', '28', [], 3)], [bxgy()])[0]).toMatchObject({
      shortfallUnits: 3,
      rewardUnits: 1,
    });

    // Four: one still free, one unit towards the next, two more to go —
    // which is what the design's own panel says at four.
    expect(reach([line('a', '28', [], 4)], [bxgy()])[0]).toMatchObject({
      shortfallUnits: 2,
      rewardUnits: 1,
    });
  });

  it('asks for the reward itself when that is what is missing', () => {
    // Buy two coffees, get a cake. The coffees are in; the cake is not, and
    // nothing happens until it is.
    const coffeeAndCake = promo({
      id: 'cake',
      nameEn: 'Two coffees, a cake',
      type: 'BUY_X_GET_Y',
      percent: null,
      targets: [
        {
          role: 'BUY',
          dishId: 'dish-a',
          categoryId: null,
          comboId: null,
          quantity: 2,
          discountPercent: null,
        },
        {
          role: 'GET',
          dishId: 'dish-cake',
          categoryId: null,
          comboId: null,
          quantity: 1,
          discountPercent: D('100'),
        },
      ],
    });

    expect(reach([line('a', '28', [], 2)], [coffeeAndCake])[0]).toMatchObject({
      shortfallUnits: 1,
      rewardUnits: 1,
    });
  });

  it('stops counting when the offer has given out all it allows', () => {
    const near = reach([line('a', '28', [], 2)], [bxgy({ maxRewardSets: 0 })]);

    expect(near).toEqual([]);
  });

  it('does not tease a guest who has none of the dish', () => {
    // "Add one more and the third is free" means nothing to someone holding
    // a burger. The smoothie's own card is where that offer belongs.
    expect(reach([line('b', '50', [])], [bxgy()])).toEqual([]);
  });

  it('keeps quiet about a promotion that is not running', () => {
    // Nothing a guest adds brings back yesterday's offer, and saying they
    // are 36 short of it is worse than silence.
    const yesterday = orderPromo({ endsAt: new Date('2026-10-06T23:59:59') });

    expect(reach([line('a', '164', [])], [yesterday])).toEqual([]);
  });

  it('keeps quiet about one that has run out of uses', () => {
    const subtotal = D('164');
    const near = unmetPromotions({
      now: new Date('2026-10-07T12:00:00'),
      subtotal,
      lines: [line('a', '164', [])],
      promotions: [orderPromo({ maxUses: 5 })],
      usageByPromotion: new Map([['order', 5]]),
    });

    expect(near).toEqual([]);
  });

  it('does not offer a dish promotion to a basket holding none of it', () => {
    // An item promotion with a minimum, on a category this basket does not
    // touch: adding money will not earn it, and the dish's own card already
    // says what would.
    const itemPromo = promo({
      minOrderAmount: D('200'),
      targets: [
        {
          role: 'APPLIES',
          dishId: null,
          categoryId: BREAKFAST,
          comboId: null,
          quantity: 1,
          discountPercent: null,
        },
      ],
    });

    expect(reach([line('b', '164', [DRINKS])], [itemPromo])).toEqual([]);
    expect(reach([line('a', '164', [BREAKFAST])], [itemPromo])).toHaveLength(1);
  });
});

/// What "buy two, get one" actually charges. The design says a guest with two
/// in the basket pays for two and is invited to take a third; worth checking
/// what the engine does before trusting either.
describe('buy two get one, by the numbers', () => {
  const smoothie = (quantity: number): PromoLine => ({
    itemId: 'line-a',
    itemType: 'DISH',
    dishId: 'dish-a',
    comboId: null,
    categoryIds: new Set<string>(),
    unitPrice: D('28'),
    quantity,
  });

  const twoPlusOne = promo({
    id: 'bxgy',
    nameEn: 'Smoothie 2 + 1',
    type: 'BUY_X_GET_Y',
    percent: null,
    targets: [
      { role: 'BUY', dishId: 'dish-a', categoryId: null, comboId: null, quantity: 2, discountPercent: null },
      { role: 'GET', dishId: 'dish-a', categoryId: null, comboId: null, quantity: 1, discountPercent: D('100') },
    ],
  });

  const chargedFor = (quantity: number) => {
    const lines = [smoothie(quantity)];
    const applied = computeAppliedPromotions({
      now: new Date('2026-10-07T12:00:00'),
      subtotal: D('28').mul(quantity),
      lines,
      promotions: [twoPlusOne],
      usageByPromotion: new Map(),
    });
    const off = applied.reduce((sum, a) => sum.add(a.discountAmount), new Prisma.Decimal(0));
    return { discount: off.toFixed(2), paid: D('28').mul(quantity).sub(off).toFixed(2) };
  };

  it('charges for both when two are in the basket', () => {
    expect(chargedFor(2)).toEqual({ discount: '0.00', paid: '56.00' });
  });

  it('gives the third one away', () => {
    expect(chargedFor(3)).toEqual({ discount: '28.00', paid: '56.00' });
  });

  it('gives away the cheapest of the lot', () => {
    // "Buy two coffees, any dessert free", with two desserts in the basket at
    // different prices. The one the cafe hands over is the cheap one.
    const DESSERTS = 'cat-desserts';
    const anyDessert = promo({
      id: 'cat-bxgy',
      nameEn: 'Two coffees, a dessert',
      type: 'BUY_X_GET_Y',
      percent: null,
      targets: [
        { role: 'BUY', dishId: null, categoryId: DRINKS, comboId: null, quantity: 2, discountPercent: null },
        { role: 'GET', dishId: null, categoryId: DESSERTS, comboId: null, quantity: 1, discountPercent: D('100') },
      ],
    });

    const applied = computeAppliedPromotions({
      now: new Date('2026-10-07T12:00:00'),
      subtotal: D('140'),
      lines: [
        line('coffee', '30', [DRINKS], 2),
        line('cake', '50', [DESSERTS], 1),
        line('cookie', '30', [DESSERTS], 1),
      ],
      promotions: [anyDessert],
      usageByPromotion: new Map(),
    });

    // The 30 cookie goes free, not the 50 cake.
    expect(applied[0].discountAmount.toFixed(2)).toBe('30.00');
    expect(applied[0].byLine).toEqual([{ itemId: 'cookie', amount: D('30') }]);
  });

  it('gives a second away at six, not at four', () => {
    expect(chargedFor(4)).toEqual({ discount: '28.00', paid: '84.00' });
    expect(chargedFor(6)).toEqual({ discount: '56.00', paid: '112.00' });
  });
});

/// A promotion held at its limit. It stops being "20% off these dishes" and
/// becomes "20% off, up to 30" — and the per-line figures stop adding up to
/// the one at the bottom, which is what a screen has to be told.
describe('a promotion that gave all it was allowed to', () => {
  const capped = promo({
    nameEn: 'Breakfast -20%',
    percent: D('20'),
    maxDiscountAmount: D('30'),
    targets: [
      {
        role: 'APPLIES',
        dishId: null,
        categoryId: BREAKFAST,
        comboId: null,
        quantity: 1,
        discountPercent: null,
      },
    ],
  });

  const run = (lines: PromoLine[]) =>
    computeAppliedPromotions({
      now: new Date('2026-10-07T12:00:00'),
      subtotal: lines.reduce(
        (sum, l) => sum.add(l.unitPrice.mul(l.quantity)),
        new Prisma.Decimal(0),
      ),
      lines,
      promotions: [capped],
      usageByPromotion: new Map(),
    });

  it('says so, and gives exactly the cap', () => {
    // 20% of 167 is 33.40, and the cap is 30.
    const applied = run([
      line('a', '45', [BREAKFAST], 3),
      line('b', '32', [BREAKFAST]),
    ]);

    expect(applied[0].discountAmount.toFixed(2)).toBe('30.00');
    expect(applied[0].capped).toBe(true);
  });

  it('says nothing of the sort when it did not reach the cap', () => {
    const applied = run([line('a', '45', [BREAKFAST])]);

    expect(applied[0].discountAmount.toFixed(2)).toBe('9.00');
    expect(applied[0].capped).toBe(false);
  });
});

/// "Add one more" is only useful advice if you know one more of what.
describe('what to add for the reward', () => {
  it('names the dish when the offer names one', () => {
    const smoothies = promo({
      id: 'bxgy',
      type: 'BUY_X_GET_Y',
      percent: null,
      targets: [
        { role: 'BUY', dishId: 'dish-a', categoryId: null, comboId: null, quantity: 2, discountPercent: null },
        { role: 'GET', dishId: 'dish-a', categoryId: null, comboId: null, quantity: 1, discountPercent: D('100') },
      ],
    });

    const near = unmetPromotions({
      now: new Date('2026-10-07T12:00:00'),
      subtotal: D('56'),
      lines: [line('a', '28', [], 2)],
      promotions: [smoothies],
      usageByPromotion: new Map(),
    });

    expect(near[0].addDishId).toBe('dish-a');
  });

  it('names nothing when the offer is on a whole category', () => {
    // Then the choice is the guest's, and a button would be making it for
    // them.
    const anyTwo = promo({
      id: 'cat-bxgy',
      type: 'BUY_X_GET_Y',
      percent: null,
      targets: [
        { role: 'BUY', dishId: null, categoryId: DRINKS, comboId: null, quantity: 2, discountPercent: null },
        { role: 'GET', dishId: null, categoryId: DRINKS, comboId: null, quantity: 1, discountPercent: D('100') },
      ],
    });

    const near = unmetPromotions({
      now: new Date('2026-10-07T12:00:00'),
      subtotal: D('56'),
      lines: [line('a', '28', [DRINKS], 2)],
      promotions: [anyTwo],
      usageByPromotion: new Map(),
    });

    expect(near[0].shortfallUnits).toBe(1);
    expect(near[0].addDishId).toBeNull();
  });
});

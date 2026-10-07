import { Prisma } from '@prisma/client';
import {
  computeAppliedPromotions,
  EnginePromotion,
  PromoLine,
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

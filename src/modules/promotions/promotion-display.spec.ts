import { Prisma } from '@prisma/client';
import {
  DisplayPromo,
  bestDishDiscount,
  categoryPromotions,
  dishOffer,
} from './promotion-display';

/// What a menu card is told about the promotions on it.
///
/// The card used to get one number — a percent — whatever kind of promotion
/// it was, so "10 off" and "for 49" both arrived as a percentage and a
/// buy-two-get-one arrived as nothing at all.
const D = (n: string | number) => new Prisma.Decimal(n);

const BREAKFAST = 'cat-breakfast';
const TIRAMISU = 'dish-tiramisu';

const promo = (over: Partial<DisplayPromo> = {}): DisplayPromo => ({
  id: 'p1',
  nameEn: 'Tiramisu -10%',
  nameRu: 'Тирамису −10%',
  nameTm: null,
  type: 'PERCENT_OFF',
  scope: 'ITEMS',
  percent: D(10),
  amount: null,
  maxDiscountAmount: null,
  minOrderAmount: null,
  startsAt: null,
  endsAt: null,
  daysOfWeek: [],
  timeFromMinutes: null,
  timeToMinutes: null,
  targets: [
    {
      role: 'APPLIES',
      dishId: TIRAMISU,
      categoryId: null,
      comboId: null,
      quantity: 1,
      discountPercent: null,
    },
  ],
  ...over,
});

const target = (over: Partial<DisplayPromo['targets'][number]>) => ({
  role: 'APPLIES',
  dishId: null,
  categoryId: null,
  comboId: null,
  quantity: 1,
  discountPercent: null,
  ...over,
});

describe('what a dish card is told', () => {
  it('names a percentage as a percentage', () => {
    const badge = bestDishDiscount(D(38), TIRAMISU, [], [promo()]);

    expect(badge).toMatchObject({
      kind: 'PERCENT_OFF',
      percent: 10,
      amountOff: null,
      fixedPrice: null,
      promoPrice: 34.2,
    });
  });

  it('names money off as money off, not as a percentage of today s price', () => {
    // A card that renders this as "-15%" is wrong tomorrow, when the dish
    // costs something else and the 10 off is still 10 off.
    const badge = bestDishDiscount(
      D(65),
      'dish-plov',
      [],
      [promo({ type: 'FIXED_OFF', percent: null, amount: D(10), targets: [target({ dishId: 'dish-plov' })] })],
    );

    expect(badge).toMatchObject({
      kind: 'FIXED_OFF',
      amountOff: 10,
      percent: null,
      promoPrice: 55,
    });
  });

  it('names a fixed price as the price it is', () => {
    const badge = bestDishDiscount(
      D(65),
      'dish-burger',
      [],
      [promo({ type: 'FIXED_PRICE', percent: null, amount: D(49), targets: [target({ dishId: 'dish-burger' })] })],
    );

    expect(badge).toMatchObject({
      kind: 'FIXED_PRICE',
      fixedPrice: 49,
      promoPrice: 49,
    });
  });

  it('shows the offer that takes the most off', () => {
    const badge = bestDishDiscount(D(100), TIRAMISU, [], [
      promo(),
      promo({ id: 'p2', type: 'FIXED_OFF', percent: null, amount: D(30) }),
    ]);

    expect(badge).toMatchObject({ kind: 'FIXED_OFF', promoPrice: 70 });
  });

  it('reaches a dish through its category', () => {
    const badge = bestDishDiscount(
      D(45),
      'dish-syrniki',
      [BREAKFAST],
      [promo({ percent: D(20), targets: [target({ categoryId: BREAKFAST })] })],
    );

    expect(badge).toMatchObject({ kind: 'PERCENT_OFF', promoPrice: 36 });
  });
});

describe('a buy-x-get-y on a dish card', () => {
  const smoothies = promo({
    id: 'bxgy',
    nameEn: 'Smoothie 2 + 1',
    type: 'BUY_X_GET_Y',
    percent: null,
    targets: [
      target({ role: 'BUY', dishId: 'dish-smoothie', quantity: 2 }),
      target({ role: 'GET', dishId: 'dish-smoothie', quantity: 1, discountPercent: D(100) }),
    ],
  });

  it('says what buys what', () => {
    expect(dishOffer('dish-smoothie', [], [smoothies])).toMatchObject({
      buyQuantity: 2,
      getQuantity: 1,
      getDiscountPercent: 100,
      nameEn: 'Smoothie 2 + 1',
    });
  });

  it('badges only a dish that counts towards the offer', () => {
    // A cake that is the reward of "buy two coffees" gets nothing: adding a
    // cake on its own earns a guest nothing, and a badge promising otherwise
    // is a lie told on the shelf.
    const coffeeAndCake = promo({
      id: 'bxgy2',
      type: 'BUY_X_GET_Y',
      percent: null,
      targets: [
        target({ role: 'BUY', dishId: 'dish-coffee', quantity: 2 }),
        target({ role: 'GET', dishId: 'dish-cake', quantity: 1, discountPercent: D(100) }),
      ],
    });

    expect(dishOffer('dish-coffee', [], [coffeeAndCake])).not.toBeNull();
    expect(dishOffer('dish-cake', [], [coffeeAndCake])).toBeNull();
  });

  it('changes no price, which is why it is reported separately', () => {
    // bestDishDiscount deliberately ignores it: the guest pays full price
    // for the dish in front of them.
    expect(bestDishDiscount(D(28), 'dish-smoothie', [], [smoothies])).toBeNull();
  });
});

describe('what a category tab is told', () => {
  it('reports a promotion aimed at the category itself', () => {
    const breakfast = promo({
      nameEn: 'Breakfast -20%',
      percent: D(20),
      maxDiscountAmount: D(30),
      targets: [target({ categoryId: BREAKFAST })],
    });

    expect(categoryPromotions(BREAKFAST, [breakfast])).toEqual([
      expect.objectContaining({
        kind: 'PERCENT_OFF',
        percent: 20,
        maxDiscountAmount: 30,
        nameEn: 'Breakfast -20%',
      }),
    ]);
  });

  it('says nothing about a promotion on one dish inside it', () => {
    // The section is not 10% off; one dessert in it is. A chip on the tab
    // would promise the whole section something it does not have.
    expect(categoryPromotions(BREAKFAST, [promo()])).toEqual([]);
  });

  it('carries the conditions, so a card can state them', () => {
    const offer = promo({
      type: 'FIXED_OFF',
      percent: null,
      amount: D(25),
      minOrderAmount: D(200),
      targets: [target({ categoryId: BREAKFAST })],
    });

    expect(categoryPromotions(BREAKFAST, [offer])[0]).toMatchObject({
      kind: 'FIXED_OFF',
      amountOff: 25,
      minOrderAmount: 200,
    });
  });

  it('reports a buy-x-get-y on the category with its counts', () => {
    const offer = promo({
      type: 'BUY_X_GET_Y',
      percent: null,
      targets: [
        target({ role: 'BUY', categoryId: BREAKFAST, quantity: 2 }),
        target({ role: 'GET', categoryId: BREAKFAST, quantity: 1, discountPercent: D(100) }),
      ],
    });

    expect(categoryPromotions(BREAKFAST, [offer])[0]).toMatchObject({
      kind: 'BUY_X_GET_Y',
      buyQuantity: 2,
      getQuantity: 1,
    });
  });

  it('leaves a category nothing covers alone', () => {
    expect(categoryPromotions('cat-drinks', [promo()])).toEqual([]);
  });
});

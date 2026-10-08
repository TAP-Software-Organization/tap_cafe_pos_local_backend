import { Prisma } from '@prisma/client';
import { billDiscount } from './bill-discount-share';
import { AppliedPromotion } from '../promotions/promotion-engine';

const D = (n: string | number) => new Prisma.Decimal(n);

/// The order behind most of these: a drink at 10 with 20% off it, and a
/// burger at 50 with nothing. Subtotal 60, discount 2.
const DRINK = 'line-drink';
const BURGER = 'line-burger';

const drinkPromo = (amount = '2'): AppliedPromotion => ({
  promotionId: 'p1',
  nameSnapshot: 'Drinks -20%',
  nameRuSnapshot: null,
  nameTmSnapshot: null,
  typeSnapshot: 'PERCENT_OFF',
  discountAmount: D(amount),
  capped: false,
  byLine: [{ itemId: DRINK, amount: D(amount) }],
});

const orderWidePromo = (amount = '6'): AppliedPromotion => ({
  promotionId: 'p2',
  nameSnapshot: 'Order -10%',
  nameRuSnapshot: null,
  nameTmSnapshot: null,
  typeSnapshot: 'PERCENT_OFF',
  discountAmount: D(amount),
  capped: false,
  byLine: [],
});

const line = (itemId: string, quantity = 1, lineQuantity = quantity) => ({
  itemId,
  quantity,
  lineQuantity,
});

const run = (
  chosen: ReturnType<typeof line>[],
  applied: AppliedPromotion[],
  billSubtotal: string,
  orderSubtotal = '60',
  orderDiscountTotal?: string,
) =>
  billDiscount({
    chosen,
    applied,
    billSubtotal: D(billSubtotal),
    orderSubtotal: D(orderSubtotal),
    orderDiscountTotal: D(
      orderDiscountTotal ??
        applied.reduce((s, a) => s + Number(a.discountAmount), 0).toFixed(2),
    ),
  }).toFixed(2);

describe('the discount on a bill for part of an order', () => {
  it('gives a dish promotion to the dish it came off', () => {
    expect(run([line(DRINK)], [drinkPromo()], '10')).toBe('2.00');
  });

  it('gives none of it to a dish it never touched', () => {
    expect(run([line(BURGER)], [drinkPromo()], '50')).toBe('0.00');
  });

  it('still adds up to the whole across the two halves', () => {
    const first = Number(run([line(DRINK)], [drinkPromo()], '10'));
    const second = Number(run([line(BURGER)], [drinkPromo()], '50'));

    expect(first + second).toBe(2);
  });

  it('hands the lot over when the bill is the whole order', () => {
    expect(run([line(DRINK), line(BURGER)], [drinkPromo()], '60')).toBe('2.00');
  });

  it('spreads an order-wide promotion, which belongs to no dish', () => {
    // 10% off the order is not off anyone's dish, so a bill for a sixth of
    // the money carries a sixth of it.
    expect(run([line(DRINK)], [orderWidePromo()], '10')).toBe('1.00');
  });

  it('does both at once, each by its own rule', () => {
    // 2 off the drink in full, plus a sixth of the 6 off the order.
    expect(run([line(DRINK)], [drinkPromo(), orderWidePromo()], '10')).toBe('3.00');
  });

  it('carries half a line its half of the discount', () => {
    // Two drinks on one line, 4 off between them; one is being paid for now.
    const twoDrinks: AppliedPromotion = {
      ...drinkPromo('4'),
      byLine: [{ itemId: DRINK, amount: D('4') }],
    };

    expect(run([line(DRINK, 1, 2)], [twoDrinks], '10', '70')).toBe('2.00');
  });

  it('keeps a capped discount capped', () => {
    // The promotions come to 2 but the branch's guardrail held the order's
    // discount to 1. A part-bill cannot hand out money the order never took
    // off, so the attribution is scaled to the figure the order records.
    expect(run([line(DRINK)], [drinkPromo()], '10', '60', '1')).toBe('1.00');
  });

  it('falls back to a money share when nothing explains the discount', () => {
    // A discount on the order with no promotion to attribute it to — one
    // applied by hand, or by a promotion that has since stopped evaluating.
    // Spreading it is what every bill did before, and is still the only
    // honest answer available.
    expect(run([line(DRINK)], [], '10', '60', '6')).toBe('1.00');
  });

  it('never exceeds what the bill is for', () => {
    // A discount larger than this half of the order would make the bill
    // negative; nothing is owed, but nothing is owed back either.
    expect(run([line(DRINK)], [drinkPromo('30')], '10', '60', '30')).toBe('10.00');
  });

  it('says nothing was taken off when nothing was', () => {
    expect(run([line(DRINK)], [], '10', '60', '0')).toBe('0.00');
  });
});

import { Prisma } from '@prisma/client';
import { discountByLine } from './line-discounts';
import { AppliedPromotion } from './promotion-engine';

const d = (n: string | number) => new Prisma.Decimal(n);

const promo = (
  over: Partial<AppliedPromotion> & { discountAmount: Prisma.Decimal },
): AppliedPromotion => ({
  promotionId: 'p1',
  nameSnapshot: 'Offer',
  nameRuSnapshot: null,
  nameTmSnapshot: null,
  typeSnapshot: 'PERCENT_OFF',
  capped: false,
  byLine: [],
  ...over,
});

describe('sharing an order discount out over its lines', () => {
  it('gives each line what the offer took off it', () => {
    const perLine = discountByLine([
      promo({
        discountAmount: d('5.00'),
        byLine: [
          { itemId: 'a', amount: d('2.00') },
          { itemId: 'b', amount: d('3.00') },
        ],
      }),
    ]);

    expect(perLine.get('a')?.toFixed(2)).toBe('2.00');
    expect(perLine.get('b')?.toFixed(2)).toBe('3.00');
  });

  it('adds up two offers that both reached the same dish', () => {
    const perLine = discountByLine([
      promo({ promotionId: 'p1', discountAmount: d('2.00'), byLine: [{ itemId: 'a', amount: d('2.00') }] }),
      promo({ promotionId: 'p2', discountAmount: d('1.50'), byLine: [{ itemId: 'a', amount: d('1.50') }] }),
    ]);

    expect(perLine.get('a')?.toFixed(2)).toBe('3.50');
  });

  /// An order-scope offer is taken off the order, not off a dish. Striking a
  /// line through for it would put the cafe's arithmetic on a line that never
  /// earned it — and the engine hands us no attribution for one anyway.
  it('leaves an order-wide offer off the lines', () => {
    const perLine = discountByLine([promo({ discountAmount: d('4.00'), byLine: [] })]);

    expect(perLine.size).toBe(0);
  });

  /// A capped offer is scaled down per line and rounded, so the shares can
  /// land a cent under what it gave. The guest who adds the paper up has to
  /// reach the figure at the bottom.
  it('hands the rounding shortfall to the line that earned most', () => {
    const perLine = discountByLine([
      promo({
        discountAmount: d('10.00'),
        capped: true,
        byLine: [
          { itemId: 'small', amount: d('3.33') },
          { itemId: 'big', amount: d('6.66') },
        ],
      }),
    ]);

    expect(perLine.get('small')?.toFixed(2)).toBe('3.33');
    expect(perLine.get('big')?.toFixed(2)).toBe('6.67');
    const summed = [...perLine.values()].reduce((s, v) => s.add(v), d(0));
    expect(summed.toFixed(2)).toBe('10.00');
  });

  it('does not invent a line for a share of nothing', () => {
    const perLine = discountByLine([
      promo({
        discountAmount: d('2.00'),
        byLine: [
          { itemId: 'a', amount: d('2.00') },
          { itemId: 'b', amount: d('0.00') },
        ],
      }),
    ]);

    expect(perLine.has('b')).toBe(false);
  });
});

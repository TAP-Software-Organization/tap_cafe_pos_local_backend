import { Prisma } from '@prisma/client';
import { priceOrder } from './order-pricing';
import { AppliedPromotion } from '../promotions/promotion-engine';

const D = (n: string | number) => new Prisma.Decimal(n);

const promo = (amount: string, id = 'p1'): AppliedPromotion => ({
  promotionId: id,
  nameSnapshot: id,
  nameRuSnapshot: null,
  nameTmSnapshot: null,
  typeSnapshot: 'PERCENT_OFF',
  discountAmount: D(amount),
  capped: false,
  byLine: [],
});

const price = (input: Parameters<typeof priceOrder>[0]) => {
  const out = priceOrder(input);
  return {
    discount: out.discountTotal.toFixed(2),
    tax: out.taxTotal.toFixed(2),
    total: out.total.toFixed(2),
  };
};

describe('what an order comes to', () => {
  it('takes the promotions off the subtotal', () => {
    expect(price({ subtotal: D(60), applied: [promo('2')] })).toEqual({
      discount: '2.00',
      tax: '0.00',
      total: '58.00',
    });
  });

  it('adds up several promotions', () => {
    expect(
      price({ subtotal: D(60), applied: [promo('2'), promo('6', 'p2')] }),
    ).toEqual({ discount: '8.00', tax: '0.00', total: '52.00' });
  });

  it('holds the discount to the branch guardrail', () => {
    // Stacked promotions coming to 30 on a 60 order, where the branch allows
    // a fifth off at most.
    expect(
      price({
        subtotal: D(60),
        applied: [promo('30')],
        maxOrderDiscountPercent: 20,
      }),
    ).toEqual({ discount: '12.00', tax: '0.00', total: '48.00' });
  });

  it('never discounts past the order itself', () => {
    expect(price({ subtotal: D(10), applied: [promo('25')] })).toEqual({
      discount: '10.00',
      tax: '0.00',
      total: '0.00',
    });
  });

  it('charges service on what is left after the discount', () => {
    // 10% of 58, not of 60 — the guest is not charged service on money they
    // did not pay.
    expect(
      price({ subtotal: D(60), applied: [promo('2')], taxPercent: 10 }),
    ).toEqual({ discount: '2.00', tax: '5.80', total: '63.80' });
  });

  it('leaves delivery out of the discount and out of the service charge', () => {
    // A promotion takes money off the food, not off the courier: service is
    // 10% of 58, and the 10 fee rides on top of everything.
    expect(
      price({
        subtotal: D(60),
        applied: [promo('2')],
        taxPercent: 10,
        deliveryFee: 10,
      }),
    ).toEqual({ discount: '2.00', tax: '5.80', total: '73.80' });
  });

  it('adds what the table cost, beside the service charge', () => {
    // Service is 10% of the 58 of food. The 20 for the table rides on top of
    // both, the way the courier's fee does: the guest who booked has not
    // eaten any more because of it.
    expect(
      price({
        subtotal: D(60),
        applied: [promo('2')],
        taxPercent: 10,
        bookingFee: 20,
      }),
    ).toEqual({ discount: '2.00', tax: '5.80', total: '83.80' });
  });

  it('carries a booking and a delivery at once', () => {
    expect(
      price({
        subtotal: D(60),
        applied: [],
        deliveryFee: 10,
        bookingFee: 20,
      }),
    ).toEqual({ discount: '0.00', tax: '0.00', total: '90.00' });
  });

  it('prices an order nothing applies to', () => {
    expect(price({ subtotal: D(60), applied: [] })).toEqual({
      discount: '0.00',
      tax: '0.00',
      total: '60.00',
    });
  });

  it('keeps the cents honest', () => {
    expect(
      price({ subtotal: D('33.33'), applied: [promo('11.11')], taxPercent: 7 }),
    ).toEqual({ discount: '11.11', tax: '1.56', total: '23.78' });
  });
});

/// Время стола на счёте: такие же строки услуг, но пришедшие из сеанса игры.
///
/// На бильярде время и есть весь счёт, поэтому процент — и скидка, и
/// наценка — считается от еды плюс время (Расул, 17 дек 2026). До этого
/// «минус 20%» на столе, где одно время, давали ноль.
describe('процент, когда на счёте есть время стола', () => {
  const time = (amount: string, opts: { discount?: boolean; session?: string } = {}) => ({
    direction: opts.discount ? 'DISCOUNT' : 'CHARGE',
    chargeType: 'FIXED',
    amount: D(amount),
    tableSessionId: opts.session ?? 's1',
  });
  const service = (direction: string, amount: string) => ({
    direction,
    chargeType: 'PERCENT',
    amount: D(amount),
  });

  it('скидывает с времени на столе, где еды нет совсем', () => {
    // 100 манат игры, «минус 20% персоналу»: 20 манат скидки, а не ноль.
    expect(
      price({ subtotal: D(0), applied: [], services: [time('100'), service('DISCOUNT', '20')] }),
    ).toEqual({ discount: '0.00', tax: '0.00', total: '80.00' });
  });

  it('складывает еду и время в одну базу', () => {
    // 50 еды и 100 игры: пятая часть от 150.
    expect(
      price({ subtotal: D(50), applied: [], services: [time('100'), service('DISCOUNT', '20')] }),
    ).toEqual({ discount: '0.00', tax: '0.00', total: '120.00' });
  });

  it('считает от времени и наценку тоже', () => {
    // Обслуживание 10% на столе с одной игрой.
    expect(
      price({ subtotal: D(0), applied: [], services: [time('100'), service('CHARGE', '10')] }),
    ).toEqual({ discount: '0.00', tax: '0.00', total: '110.00' });
  });

  it('берёт время за вычетом доли того, кто рассчитался отдельно', () => {
    // Игра на 100, один игрок уже заплатил 40 своим счётом — сеанс снял их
    // минусовой строкой. Скидка идёт с оставшихся 60.
    expect(
      price({
        subtotal: D(0),
        applied: [],
        services: [time('100'), time('40', { discount: true }), service('DISCOUNT', '50')],
      }),
    ).toEqual({ discount: '0.00', tax: '0.00', total: '30.00' });
  });

  it('не считает процент с еды дважды, когда времени нет', () => {
    expect(
      price({ subtotal: D(100), applied: [], services: [service('DISCOUNT', '20')] }),
    ).toEqual({ discount: '0.00', tax: '0.00', total: '80.00' });
  });

  it('держит счёт на нуле, когда скидка больше, чем игра', () => {
    expect(
      price({ subtotal: D(0), applied: [], services: [time('100'), service('DISCOUNT', '150')] }),
    ).toEqual({ discount: '0.00', tax: '0.00', total: '0.00' });
  });

  it('ставит процент за обслуживание на еду и время вместе', () => {
    expect(
      price({ subtotal: D(60), applied: [], taxPercent: 10, services: [time('40')] }),
    ).toEqual({ discount: '0.00', tax: '10.00', total: '110.00' });
  });
});

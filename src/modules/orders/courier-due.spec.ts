import { courierDue, courierDueLeft, courierHasPaid, CourierDueSource } from './courier-due';

const order = (over: Partial<CourierDueSource> = {}): CourierDueSource => ({
  orderType: 'DELIVERY',
  total: '110.00',
  deliveryFee: '10.00',
  amountPaid: '0',
  paymentMethod: 'CASH',
  ...over,
});

const fixed = (v: { toFixed(n: number): string } | null) => (v === null ? null : v.toFixed(2));

describe('what the courier pays at pickup', () => {
  it('is the bill without the delivery fee for a cash delivery', () => {
    expect(fixed(courierDue(order()))).toBe('100.00');
  });

  it('is the whole bill when the delivery is free', () => {
    expect(fixed(courierDue(order({ deliveryFee: '0' })))).toBe('110.00');
  });

  it('is nothing when the guest already paid online by card', () => {
    expect(fixed(courierDue(order({ paymentMethod: 'CARD', amountPaid: '110.00' })))).toBe('0.00');
  });

  it('is the cash rule for a card order nobody has paid yet', () => {
    // Online card payment is not live: a CARD order with no money in is
    // collected like a cash one until it is.
    expect(fixed(courierDue(order({ paymentMethod: 'CARD' })))).toBe('100.00');
  });

  it('never goes below zero', () => {
    expect(fixed(courierDue(order({ total: '5.00', deliveryFee: '10.00' })))).toBe('0.00');
  });

  it('is not a thing for dine-in or takeaway', () => {
    expect(courierDue(order({ orderType: 'DINE_IN' }))).toBeNull();
    expect(courierDue(order({ orderType: 'TAKEAWAY' }))).toBeNull();
    expect(courierDueLeft(order({ orderType: 'TAKEAWAY' }))).toBeNull();
  });
});

describe('what is still to take from the courier', () => {
  it('is all of it before anything is paid', () => {
    expect(fixed(courierDueLeft(order()))).toBe('100.00');
  });

  it('goes down with a part payment', () => {
    expect(fixed(courierDueLeft(order({ amountPaid: '40' })))).toBe('60.00');
  });

  it('is nothing once the courier paid, and never negative if more came in', () => {
    expect(fixed(courierDueLeft(order({ amountPaid: '100' })))).toBe('0.00');
    expect(fixed(courierDueLeft(order({ amountPaid: '110' })))).toBe('0.00');
  });
});

describe('whether the courier has paid', () => {
  it('needs the courier share, not the whole total', () => {
    expect(courierHasPaid(order(), '99.99')).toBe(false);
    expect(courierHasPaid(order(), '100')).toBe(true);
    expect(courierHasPaid(order(), '110')).toBe(true);
  });

  it('reads the amount given over the column', () => {
    // The column can be a stale copy from the server; the caller passes the
    // sum of the payment rows.
    expect(courierHasPaid(order({ amountPaid: '0' }), '100')).toBe(true);
    expect(courierHasPaid(order({ amountPaid: '100' }), '0')).toBe(false);
  });

  it('is true for an order paid online by card', () => {
    expect(courierHasPaid(order({ paymentMethod: 'CARD' }), '110')).toBe(true);
  });

  it('is never true for an order that is not a delivery', () => {
    expect(courierHasPaid(order({ orderType: 'DINE_IN' }), '1000')).toBe(false);
  });
});

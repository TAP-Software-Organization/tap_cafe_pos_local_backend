import {
  courierDelivered,
  courierDue,
  courierDueLeft,
  deliveryPaid,
  CourierDueSource,
} from './courier-due';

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

  it('is nothing for a card order whose payment has not come through yet', () => {
    // The guest pays by card, not through the courier — same as the
    // server's payAtPickup (null for CARD).
    expect(fixed(courierDue(order({ paymentMethod: 'CARD' })))).toBe('0.00');
    expect(fixed(courierDueLeft(order({ paymentMethod: 'CARD' })))).toBe('0.00');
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

describe('whether a delivery is paid for', () => {
  it('needs the courier share, not the whole total', () => {
    expect(deliveryPaid(order(), '99.99')).toBe(false);
    expect(deliveryPaid(order(), '100')).toBe(true);
    expect(deliveryPaid(order(), '110')).toBe(true);
  });

  it('reads the amount given over the column', () => {
    // The column can be a stale copy from the server; the caller passes the
    // sum of the payment rows.
    expect(deliveryPaid(order({ amountPaid: '0' }), '100')).toBe(true);
    expect(deliveryPaid(order({ amountPaid: '100' }), '0')).toBe(false);
  });

  it('needs the whole total on a card order', () => {
    expect(deliveryPaid(order({ paymentMethod: 'CARD' }), '110')).toBe(true);
    // Courier owes nothing, but the guest's card has not paid: not paid.
    expect(deliveryPaid(order({ paymentMethod: 'CARD' }), '0')).toBe(false);
    expect(deliveryPaid(order({ paymentMethod: 'CARD' }), '100')).toBe(false);
  });

  it('is never true for an order that is not a delivery', () => {
    expect(deliveryPaid(order({ orderType: 'DINE_IN' }), '1000')).toBe(false);
  });
});

describe('whether the courier has handed it over', () => {
  it('goes by the delivery row, whatever the order row says', () => {
    expect(courierDelivered({ orderStatus: 'READY' }, { status: 'DELIVERED' })).toBe(true);
    expect(courierDelivered({ orderStatus: 'DELIVERED' }, { status: 'PICKED_UP' })).toBe(false);
    expect(courierDelivered({ orderStatus: 'DELIVERED' }, { status: 'FAILED' })).toBe(false);
  });

  it('goes by the order when there is no delivery row', () => {
    expect(courierDelivered({ orderStatus: 'DELIVERED' }, null)).toBe(true);
    expect(courierDelivered({ orderStatus: 'READY' }, null)).toBe(false);
  });
});

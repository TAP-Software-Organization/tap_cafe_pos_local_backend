import {
  branchTakesDeliveryFee,
  courierDelivered,
  courierDue,
  courierDueLeft,
  deliveryFeeToCafeOf,
  deliveryPaid,
  effectiveFeeToCafe,
  needsBranchFeeFlag,
  orderFeeToCafe,
  withCourierDue,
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

describe('a branch that takes the delivery fee itself (delivery_fee_to_cafe, 12 Dec 2026)', () => {
  it('has the courier hand over the whole total in cash', () => {
    expect(fixed(courierDue(order(), true))).toBe('110.00');
    expect(fixed(courierDueLeft(order({ amountPaid: '100' }), true))).toBe('10.00');
    expect(fixed(courierDueLeft(order({ amountPaid: '110' }), true))).toBe('0.00');
  });

  it('still owes nothing at pickup for a card delivery', () => {
    expect(fixed(courierDue(order({ paymentMethod: 'CARD' }), true))).toBe('0.00');
  });

  it('is paid for only once the fee is in too', () => {
    expect(deliveryPaid(order(), '100', true)).toBe(false);
    expect(deliveryPaid(order(), '110', true)).toBe(true);
  });

  it('decorates the order with the same figures', () => {
    const d = withCourierDue(order(), true);
    expect(fixed(d.courierDue)).toBe('110.00');
    expect(fixed(d.courierDueLeft)).toBe('110.00');
    expect(fixed(withCourierDue(order()).courierDue)).toBe('100.00');
  });

  it('is still not a thing for dine-in', () => {
    expect(courierDue(order({ orderType: 'DINE_IN' }), true)).toBeNull();
  });
});

describe('reading the branch flag', () => {
  const db = (flagged: string[]) => {
    const findMany = jest.fn(async ({ where }: { where: { id?: { in: string[] } } }) =>
      flagged.filter((id) => !where.id || where.id.in.includes(id)).map((id) => ({ id })),
    );
    return { branch: { findMany } } as never as { branch: { findMany: jest.Mock } };
  };

  it('asks once for a whole list, whatever the number of orders', async () => {
    const d = db(['b1']);
    const keep = await deliveryFeeToCafeOf(d as never, ['b1', 'b1', 'b2', 'b1']);
    expect(d.branch.findMany).toHaveBeenCalledTimes(1);
    expect(d.branch.findMany.mock.calls[0][0].where).toEqual({ id: { in: ['b1', 'b2'] }, deliveryFeeToCafe: true });
    expect(keep.has('b1')).toBe(true);
    expect(keep.has('b2')).toBe(false);
  });

  it('does not ask at all when there is no delivery in the list', async () => {
    const d = db(['b1']);
    expect((await deliveryFeeToCafeOf(d as never, [])).size).toBe(0);
    expect(d.branch.findMany).not.toHaveBeenCalled();
  });

  it('reads one branch', async () => {
    expect(await branchTakesDeliveryFee(db(['b1']) as never, 'b1')).toBe(true);
    expect(await branchTakesDeliveryFee(db([]) as never, 'b1')).toBe(false);
  });
});

describe('the order decides whose the delivery fee is (12 Dec 2026, part 2)', () => {
  it('an order «to the cafe» in a branch that leaves the fee to couriers: the whole total', () => {
    const o = order({ deliveryFeeToCafe: true });
    expect(fixed(courierDue(o, false))).toBe('110.00');
    expect(deliveryPaid(o, '100', false)).toBe(false);
    expect(withCourierDue(o, false).deliveryFeeToCafe).toBe(true);
  });

  it('an order «to the couriers» in a branch that takes the fee: the bill without it', () => {
    const o = order({ deliveryFeeToCafe: false });
    expect(fixed(courierDue(o, true))).toBe('100.00');
    expect(deliveryPaid(o, '100', true)).toBe(true);
    expect(withCourierDue(o, true).deliveryFeeToCafe).toBe(false);
  });

  it('an order with no choice (NULL, older than the column) follows its branch', () => {
    expect(fixed(courierDue(order({ deliveryFeeToCafe: null }), true))).toBe('110.00');
    expect(fixed(courierDue(order({ deliveryFeeToCafe: null }), false))).toBe('100.00');
    expect(withCourierDue(order({ deliveryFeeToCafe: null }), true).deliveryFeeToCafe).toBe(true);
    expect(withCourierDue(order({ deliveryFeeToCafe: null })).deliveryFeeToCafe).toBe(false);
    expect(effectiveFeeToCafe({}, false)).toBe(false);
  });

  it('says nothing (null) for an order that is not a delivery', () => {
    expect(withCourierDue(order({ orderType: 'DINE_IN', deliveryFeeToCafe: null }), true).deliveryFeeToCafe).toBeNull();
  });

  it('asks the branch only for a delivery without a choice of its own', async () => {
    const findMany = jest.fn(async () => [{ id: 'b1' }]);
    const db = { branch: { findMany } } as never;
    expect(needsBranchFeeFlag({ orderType: 'DELIVERY', deliveryFeeToCafe: null })).toBe(true);
    expect(needsBranchFeeFlag({ orderType: 'DELIVERY', deliveryFeeToCafe: false })).toBe(false);
    expect(needsBranchFeeFlag({ orderType: 'TAKEAWAY', deliveryFeeToCafe: null })).toBe(false);
    expect(await orderFeeToCafe(db, { orderType: 'DELIVERY', branchId: 'b1', deliveryFeeToCafe: false })).toBe(false);
    expect(await orderFeeToCafe(db, { orderType: 'TAKEAWAY', branchId: 'b1', deliveryFeeToCafe: null })).toBe(false);
    expect(findMany).not.toHaveBeenCalled();
    expect(await orderFeeToCafe(db, { orderType: 'DELIVERY', branchId: 'b1', deliveryFeeToCafe: null })).toBe(true);
    expect(findMany).toHaveBeenCalledTimes(1);
  });
});

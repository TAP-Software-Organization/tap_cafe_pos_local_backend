import { billStaff } from './bill-staff';

describe('billStaff', () => {
  it('a table gets both names', () => {
    expect(
      billStaff({
        orderType: 'DINE_IN',
        servedByName: 'Jemal',
        billedByName: 'Selbi',
      }),
    ).toEqual({ waiterName: 'Jemal', cashierName: 'Selbi' });
  });

  it('a delivery gets the cashier only', () => {
    // `servedByName` here is the cashier under another name: a delivery order
    // records whoever keyed it in. Printing it as the waiter would put the
    // same person on the paper twice, once under a role nobody filled.
    expect(
      billStaff({
        orderType: 'DELIVERY',
        servedByName: 'Selbi',
        billedByName: 'Selbi',
      }),
    ).toEqual({ waiterName: null, cashierName: 'Selbi' });
  });

  it('takeaway keeps its waiter', () => {
    // Deliberate, and worth revisiting if the counter disagrees: somebody took
    // the order and handed the bag across, and a guest can come back and ask
    // for them. Only a delivery has nobody in the room.
    expect(
      billStaff({
        orderType: 'TAKEAWAY',
        servedByName: 'Kerim',
        billedByName: 'Selbi',
      }),
    ).toEqual({ waiterName: 'Kerim', cashierName: 'Selbi' });
  });

  it('one person doing both jobs is named twice, under each', () => {
    expect(
      billStaff({
        orderType: 'DINE_IN',
        servedByName: 'Selbi',
        billedByName: 'Selbi',
      }),
    ).toEqual({ waiterName: 'Selbi', cashierName: 'Selbi' });
  });

  it('a staff account with no display name adds no line', () => {
    expect(
      billStaff({
        orderType: 'DINE_IN',
        servedByName: null,
        billedByName: null,
      }),
    ).toEqual({ waiterName: null, cashierName: null });
  });
});

import { discountLines } from './bill-discounts';

describe('discountLines', () => {
  const plainLabel = 'Скидка';

  it('names the promotion that took the money off', () => {
    expect(
      discountLines({
        discountTotal: '8.40',
        promotions: [{ nameSnapshot: '10% завтрак', discountAmount: '8.40' }],
        plainLabel,
      }),
    ).toEqual([{ label: '10% завтрак', amount: '8.40' }]);
  });

  it('gives each promotion its own line', () => {
    expect(
      discountLines({
        discountTotal: '13.00',
        promotions: [
          { nameSnapshot: '10% завтрак', discountAmount: '8.00' },
          { nameSnapshot: 'Кофе в подарок', discountAmount: '5.00' },
        ],
        plainLabel,
      }),
    ).toEqual([
      { label: '10% завтрак', amount: '8.00' },
      { label: 'Кофе в подарок', amount: '5.00' },
    ]);
  });

  it('accounts for money no promotion explains', () => {
    // A cashier took five off by hand. Printing only the promotion would leave
    // a receipt whose lines do not add up to its own total.
    expect(
      discountLines({
        discountTotal: '13.00',
        promotions: [{ nameSnapshot: '10% завтрак', discountAmount: '8.00' }],
        plainLabel,
      }),
    ).toEqual([
      { label: '10% завтрак', amount: '8.00' },
      { label: 'Скидка', amount: '5.00' },
    ]);
  });

  it('says nothing when nothing came off', () => {
    expect(
      discountLines({ discountTotal: '0.00', promotions: [], plainLabel }),
    ).toEqual([]);
  });

  it('falls back to one honest line when the ledger claims more than the bill', () => {
    // A disagreement between the ledger and the total is a bug somewhere else;
    // the receipt's job is not to print several confident wrong numbers while
    // it is being found.
    expect(
      discountLines({
        discountTotal: '5.00',
        promotions: [{ nameSnapshot: '10% завтрак', discountAmount: '8.00' }],
        plainLabel,
      }),
    ).toEqual([{ label: 'Скидка', amount: '5.00' }]);
  });

  it('ignores a promotion that took nothing off', () => {
    // It applied and came to zero — a line reading "−0.00" is noise on paper
    // somebody is holding in a queue.
    expect(
      discountLines({
        discountTotal: '8.00',
        promotions: [
          { nameSnapshot: '10% завтрак', discountAmount: '8.00' },
          { nameSnapshot: 'Пустая акция', discountAmount: '0.00' },
        ],
        plainLabel,
      }),
    ).toEqual([{ label: '10% завтрак', amount: '8.00' }]);
  });

  it('keeps the cents honest across several promotions', () => {
    // 0.1 + 0.2 is not 0.3 in binary, and a stray cent here prints an extra
    // line claiming the bill does not add up.
    expect(
      discountLines({
        discountTotal: '0.30',
        promotions: [
          { nameSnapshot: 'A', discountAmount: '0.10' },
          { nameSnapshot: 'B', discountAmount: '0.20' },
        ],
        plainLabel,
      }),
    ).toEqual([
      { label: 'A', amount: '0.10' },
      { label: 'B', amount: '0.20' },
    ]);
  });
});

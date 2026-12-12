import { Prisma } from '@prisma/client';
import { ShiftDrawerService } from './shift-drawer.service';

/// The drawer sum without a database: what each part adds or takes away.
describe('ShiftDrawerService', () => {
  const D = (v: number) => new Prisma.Decimal(v);
  const shift = {
    id: 's1',
    branchId: 'b1',
    openedAt: new Date('2026-12-08T05:00:00Z'),
    closedAt: null,
    openingCash: D(200),
  } as never;

  type ByType = Record<string, number>;
  function fakeDb(o: {
    pay?: number | ByType;
    refund?: number | ByType;
    debt?: number | ByType;
    moves?: [string, number][];
    /// The couriers' delivery fee in the shift's payments, by payment type (`fee_cut` summed).
    fees?: ByType;
  }) {
    const calls: Record<string, unknown>[] = [];
    const sql: string[] = [];
    let n = 0;
    const rows = (v?: number | ByType) =>
      v == null ? [] : Object.entries(typeof v === 'number' ? { CASH: v } : v).map(([type, a]) => ({ type, _sum: { amount: D(a) } }));
    return {
      calls,
      orderPayment: {
        groupBy: jest.fn(async (q: Record<string, unknown>) => {
          calls.push(q);
          // The first call is payments, the second refunds.
          return rows(n++ === 0 ? o.pay : o.refund);
        }),
      },
      debtPayment: { groupBy: jest.fn(async () => rows(o.debt)) },
      cashMovement: {
        groupBy: jest.fn(async () => (o.moves ?? []).map(([type, v]) => ({ type, _sum: { amount: D(v) } }))),
      },
      cashTransfer: {
        aggregate: jest.fn(async () => ({ _sum: { amount: null } })),
      },
      sql,
      $queryRaw: jest.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
        sql.push(Prisma.sql(strings, ...(values as Prisma.Sql[])).sql);
        return Object.entries(o.fees ?? {}).map(([type, a]) => ({ shiftId: 's1', type, amount: String(a) }));
      }),
    };
  }

  it('adds cash in and takes every outflow off', async () => {
    const db = fakeDb({
      pay: 310.5,
      refund: 10.25,
      debt: 40,
      moves: [['CASH_IN', 100], ['EXPENSE', 30], ['SALARY_ADVANCE', 50], ['CASH_OUT', 70]],
    });
    const drawer = await new ShiftDrawerService(db as never).drawer(shift);
    expect(drawer).toEqual({
      openingCash: '200.00',
      cashPayments: '310.50',
      cashRefunds: '10.25',
      debtRepaidCash: '40.00',
      cashIn: '100.00',
      expenses: '30.00',
      salaryAdvances: '50.00',
      cashOut: '70.00',
      transfersOut: '0.00',
      transfersIn: '0.00',
      // 200 + 310.50 − 10.25 + 40 + 100 − 30 − 50 − 70
      expectedCash: '490.25',
      cardPayments: '0.00',
      cardRefunds: '0.00',
      debtRepaidCard: '0.00',
      expectedCard: '0.00',
      otherPayments: '0.00',
      otherRefunds: '0.00',
      deliveryFeesCash: '0.00',
      deliveryFeesCard: '0.00',
      deliveryFeesOther: '0.00',
    });
  });

  it('is the opening cash when nothing happened', async () => {
    const drawer = await new ShiftDrawerService(fakeDb({}) as never).drawer(shift);
    expect(drawer.expectedCash).toBe('200.00');
    expect(drawer.expenses).toBe('0.00');
  });

  it('a reversed expense (its sum already netted per kind) gives the money back', async () => {
    const drawer = await new ShiftDrawerService(fakeDb({ moves: [['EXPENSE', 0]] }) as never).drawer(shift);
    expect(drawer.expectedCash).toBe('200.00');
  });

  it('counts refunds by when they happened, not by the shift they are booked on', async () => {
    const db = fakeDb({});
    await new ShiftDrawerService(db as never).drawer(shift);
    const refunds = db.calls[1] as { where: Record<string, unknown> };
    expect(refunds.where).toMatchObject({ branchId: 'b1', status: 'REFUNDED' });
    expect(refunds.where).not.toHaveProperty('shiftId');
  });

  it('counts the terminal on its own: card payments − card refunds + debts repaid by card', async () => {
    const db = fakeDb({
      pay: { CASH: 100, CARD: 450, GIFT_CARD: 30 },
      refund: { CARD: 50 },
      debt: { CASH: 20, CARD: 70 },
    });
    const drawer = await new ShiftDrawerService(db as never).drawer(shift);
    expect(drawer.expectedCash).toBe('320.00'); // 200 + 100 + 20
    expect(drawer.cardPayments).toBe('450.00');
    expect(drawer.cardRefunds).toBe('50.00');
    expect(drawer.debtRepaidCard).toBe('70.00');
    expect(drawer.expectedCard).toBe('470.00'); // 450 − 50 + 70
    expect(drawer.otherPayments).toBe('30.00');
  });

  describe('the delivery fee the couriers keep (12 Dec 2026)', () => {
    it('comes off the payments and out of the expected cash; the old lines still add up', async () => {
      // Lounge Bar, 11 Dec: 41 392.30 in cash, 1 677.00 of it delivery fees.
      const db = fakeDb({ pay: { CASH: 41392.3, CARD: 500 }, fees: { CASH: 1677, CARD: 20 } });
      const drawer = await new ShiftDrawerService(db as never).drawer(shift);
      expect(drawer.deliveryFeesCash).toBe('1677.00');
      expect(drawer.deliveryFeesCard).toBe('20.00');
      expect(drawer.cashPayments).toBe('39715.30'); // 41 392.30 − 1 677
      // 200 + 39 715.30: 1 677 less than before the change.
      expect(drawer.expectedCash).toBe('39915.30');
      expect(drawer.cardPayments).toBe('480.00');
      expect(drawer.expectedCard).toBe('480.00');
      // A till that does not know deliveryFeesCash adds its lines as before.
      expect(Number(drawer.openingCash) + Number(drawer.cashPayments)).toBeCloseTo(Number(drawer.expectedCash), 2);
    });

    it('takes nothing off for a branch that keeps the fee (the query returns no rows)', async () => {
      const db = fakeDb({ pay: { CASH: 41392.3 } });
      const drawer = await new ShiftDrawerService(db as never).drawer(shift);
      expect(drawer.cashPayments).toBe('41392.30');
      expect(drawer.expectedCash).toBe('41592.30');
      expect(drawer.deliveryFeesCash).toBe('0.00');
      expect(drawer.deliveryFeesCard).toBe('0.00');
    });

    it('asks for the fee with the cabinet\'s rule: latest payment, capped, not for a branch keeping it', async () => {
      const db = fakeDb({});
      await new ShiftDrawerService(db as never).drawer(shift);
      const q = db.sql.join('\n');
      expect(q).toContain('LEAST(o.delivery_fee, GREATEST(0, paid.cap - (o.total - o.delivery_fee)))');
      expect(q).toContain('NOT COALESCE(o.delivery_fee_to_cafe, b.delivery_fee_to_cafe, false)');
      expect(q).toContain('CASE WHEN pw.id = fee.last_id THEN LEAST(fee.fee, pw.amount) ELSE 0 END AS fee_cut');
      expect(q).toContain('SUM(pn.fee_cut)');
      expect(q).toContain('op.shift_id = ');
    });

    it('counts a gift-card fee under other payments', async () => {
      const db = fakeDb({ pay: { GIFT_CARD: 60 }, fees: { GIFT_CARD: 10 } });
      const drawer = await new ShiftDrawerService(db as never).drawer(shift);
      expect(drawer.otherPayments).toBe('50.00');
      expect(drawer.deliveryFeesOther).toBe('10.00');
      expect(drawer.expectedCash).toBe('200.00');
    });
  });
});

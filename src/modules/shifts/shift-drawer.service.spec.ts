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

  function fakeDb(o: { pay?: number; refund?: number; debt?: number; moves?: [string, number][] }) {
    const calls: Record<string, unknown>[] = [];
    let n = 0;
    return {
      calls,
      orderPayment: {
        aggregate: jest.fn(async (q: Record<string, unknown>) => {
          calls.push(q);
          // The first call is payments, the second refunds.
          const v = n++ === 0 ? o.pay : o.refund;
          return { _sum: { amount: v == null ? null : D(v) } };
        }),
      },
      debtPayment: { aggregate: jest.fn(async () => ({ _sum: { amount: o.debt == null ? null : D(o.debt) } })) },
      cashMovement: {
        groupBy: jest.fn(async () => (o.moves ?? []).map(([type, v]) => ({ type, _sum: { amount: D(v) } }))),
      },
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
      // 200 + 310.50 − 10.25 + 40 + 100 − 30 − 50 − 70
      expectedCash: '490.25',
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
    expect(refunds.where).toMatchObject({ branchId: 'b1', type: 'CASH', status: 'REFUNDED' });
    expect(refunds.where).not.toHaveProperty('shiftId');
  });
});

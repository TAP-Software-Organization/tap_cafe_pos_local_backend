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
  function fakeDb(o: { pay?: number | ByType; refund?: number | ByType; debt?: number | ByType; moves?: [string, number][] }) {
    const calls: Record<string, unknown>[] = [];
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
});

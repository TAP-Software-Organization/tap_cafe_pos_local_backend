import { Injectable } from '@nestjs/common';
import { Prisma, Shift } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service';
import { ZERO } from '../../common/utils/money';

/** Клиент Prisma или транзакция. */
type Db = Prisma.TransactionClient | PrismaService;

/// What should be in the drawer, and where each part of it came from. Every
/// figure is a string with two decimals, like every other sum the box serves.
export interface ShiftDrawer {
  openingCash: string;
  /// Cash taken for orders in this shift.
  cashPayments: string;
  /// Cash given back to guests and couriers while this shift was open.
  cashRefunds: string;
  /// Cash paid towards a debt in this shift («В долг»).
  debtRepaidCash: string;
  /// Till cash movements («Бухгалтерия», фаза 2), each kind on its own,
  /// a reversal already taken off its kind.
  cashIn: string;
  expenses: string;
  salaryAdvances: string;
  cashOut: string;
  /// opening + payments − refunds + debts repaid + cash in − expenses −
  /// advances − cash out.
  expectedCash: string;
}

/**
 * Сколько наличных должно быть в ящике (Rasul, 8 Dec 2026).
 *
 *   открытие + оплаты наличными − возвраты наличными + погашения долгов
 *   наличными + внесения − расходы − авансы − изъятия.
 *
 * Возвраты берутся по времени, а не по смене строки: возврат оплаты из
 * прошлой смены записывается на ту смену, а деньги уходят из сегодняшнего
 * ящика. Смена у филиала открыта одна, так что окно смены — это и есть ящик.
 * Остальное — по смене строки: оплату, погашение и движение пишут в открытую.
 */
@Injectable()
export class ShiftDrawerService {
  constructor(private readonly prisma: PrismaService) {}

  async drawer(shift: Shift, db: Db = this.prisma): Promise<ShiftDrawer> {
    const until = shift.closedAt ?? new Date();
    const window = { gte: shift.openedAt, lte: until };
    const [payments, refunds, debts, moves] = await Promise.all([
      db.orderPayment.aggregate({
        where: { shiftId: shift.id, type: 'CASH', status: 'CAPTURED', refundOf: null },
        _sum: { amount: true },
      }),
      db.orderPayment.aggregate({
        where: {
          branchId: shift.branchId,
          type: 'CASH',
          status: 'REFUNDED',
          refundOf: { not: null },
          OR: [{ refundedAt: window }, { refundedAt: null, createdAt: window }],
        },
        _sum: { amount: true },
      }),
      db.debtPayment.aggregate({
        where: { shiftId: shift.id, type: 'CASH' },
        _sum: { amount: true },
      }),
      db.cashMovement.groupBy({
        by: ['type'],
        where: { shiftId: shift.id },
        _sum: { amount: true },
      }),
    ]);
    const kind = (type: string) => moves.find((m) => m.type === type)?._sum.amount ?? ZERO;

    const opening = new Prisma.Decimal(shift.openingCash);
    const cashPayments = payments._sum.amount ?? ZERO;
    const cashRefunds = refunds._sum.amount ?? ZERO;
    const debtRepaidCash = debts._sum.amount ?? ZERO;
    const cashIn = kind('CASH_IN');
    const expenses = kind('EXPENSE');
    const salaryAdvances = kind('SALARY_ADVANCE');
    const cashOut = kind('CASH_OUT');
    const expected = opening
      .add(cashPayments)
      .sub(cashRefunds)
      .add(debtRepaidCash)
      .add(cashIn)
      .sub(expenses)
      .sub(salaryAdvances)
      .sub(cashOut);

    return {
      openingCash: opening.toFixed(2),
      cashPayments: cashPayments.toFixed(2),
      cashRefunds: cashRefunds.toFixed(2),
      debtRepaidCash: debtRepaidCash.toFixed(2),
      cashIn: cashIn.toFixed(2),
      expenses: expenses.toFixed(2),
      salaryAdvances: salaryAdvances.toFixed(2),
      cashOut: cashOut.toFixed(2),
      expectedCash: expected.toFixed(2),
    };
  }
}

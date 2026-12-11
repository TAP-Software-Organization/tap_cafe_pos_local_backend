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
  /// Переводы между кассами (11 дек 2026): отдано из ящика (ждёт или
  /// принято) и принято в ящик в эту смену. Поля добавлены — касса, которая
  /// их не знает, читает ящик как раньше: ожидаемые наличные уже их учли.
  transfersOut: string;
  transfersIn: string;
  /// opening + payments − refunds + debts repaid + cash in − expenses −
  /// advances − cash out.
  expectedCash: string;
  /// Card (terminal) money of the shift, the same way: payments − refunds +
  /// debts repaid by card. What the terminal's end-of-day total should show
  /// (сверка смены, 9 Dec 2026). Added fields — a till that does not know
  /// them reads the drawer as before.
  cardPayments: string;
  cardRefunds: string;
  debtRepaidCard: string;
  expectedCard: string;
  /// Everything else the till took (gift cards): not in the drawer, not on
  /// the terminal, still the shift's money.
  otherPayments: string;
  otherRefunds: string;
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
    // Four grouped queries for the whole drawer, whatever the methods —
    // never one per method.
    const [payments, refunds, debts, moves, tOut, tIn] = await Promise.all([
      db.orderPayment.groupBy({
        by: ['type'],
        where: { shiftId: shift.id, status: 'CAPTURED', refundOf: null },
        _sum: { amount: true },
      }),
      db.orderPayment.groupBy({
        by: ['type'],
        where: {
          branchId: shift.branchId,
          status: 'REFUNDED',
          refundOf: { not: null },
          OR: [{ refundedAt: window }, { refundedAt: null, createdAt: window }],
        },
        _sum: { amount: true },
      }),
      db.debtPayment.groupBy({
        by: ['type'],
        where: { shiftId: shift.id },
        _sum: { amount: true },
      }),
      db.cashMovement.groupBy({
        by: ['type'],
        where: { shiftId: shift.id },
        _sum: { amount: true },
      }),
      db.cashTransfer.aggregate({
        where: { fromShiftId: shift.id, fromDeskId: null, status: { in: ['PENDING', 'ACCEPTED'] } },
        _sum: { amount: true },
      }),
      db.cashTransfer.aggregate({
        where: { toShiftId: shift.id, toDeskId: null, status: 'ACCEPTED' },
        _sum: { amount: true },
      }),
    ]);
    type Row = { type: string; _sum: { amount: Prisma.Decimal | null } };
    const of = (rows: Row[], type: string) =>
      rows.find((r) => String(r.type) === type)?._sum.amount ?? ZERO;
    const rest = (rows: Row[]) =>
      rows
        .filter((r) => String(r.type) !== 'CASH' && String(r.type) !== 'CARD')
        .reduce<Prisma.Decimal>((a, r) => a.add(r._sum.amount ?? ZERO), ZERO);
    const kind = (type: string) => of(moves as Row[], type);

    const opening = new Prisma.Decimal(shift.openingCash);
    const cashPayments = of(payments as Row[], 'CASH');
    const cashRefunds = of(refunds as Row[], 'CASH');
    const debtRepaidCash = of(debts as Row[], 'CASH');
    const cashIn = kind('CASH_IN');
    const expenses = kind('EXPENSE');
    const salaryAdvances = kind('SALARY_ADVANCE');
    const cashOut = kind('CASH_OUT');
    const transfersOut = tOut._sum.amount ?? ZERO;
    const transfersIn = tIn._sum.amount ?? ZERO;
    const expected = opening
      .add(cashPayments)
      .sub(cashRefunds)
      .add(debtRepaidCash)
      .add(cashIn)
      .sub(expenses)
      .sub(salaryAdvances)
      .sub(cashOut)
      .sub(transfersOut)
      .add(transfersIn);
    const cardPayments = of(payments as Row[], 'CARD');
    const cardRefunds = of(refunds as Row[], 'CARD');
    const debtRepaidCard = of(debts as Row[], 'CARD');
    const expectedCard = cardPayments.sub(cardRefunds).add(debtRepaidCard);

    return {
      openingCash: opening.toFixed(2),
      cashPayments: cashPayments.toFixed(2),
      cashRefunds: cashRefunds.toFixed(2),
      debtRepaidCash: debtRepaidCash.toFixed(2),
      cashIn: cashIn.toFixed(2),
      expenses: expenses.toFixed(2),
      salaryAdvances: salaryAdvances.toFixed(2),
      cashOut: cashOut.toFixed(2),
      transfersOut: transfersOut.toFixed(2),
      transfersIn: transfersIn.toFixed(2),
      expectedCash: expected.toFixed(2),
      cardPayments: cardPayments.toFixed(2),
      cardRefunds: cardRefunds.toFixed(2),
      debtRepaidCard: debtRepaidCard.toFixed(2),
      expectedCard: expectedCard.toFixed(2),
      otherPayments: rest(payments as Row[]).toFixed(2),
      otherRefunds: rest(refunds as Row[]).toFixed(2),
    };
  }
}

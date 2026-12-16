import { OrderJournalService } from '../order-journal/order-journal.service';
import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service';
import { httpFail } from '../../common/utils/http-fail';
import { RequestContext } from '../../common/types/request-context';
import { OpenShiftDto } from './dto/open-shift.dto';
import { CloseShiftDto } from './dto/close-shift.dto';
import { ShiftDrawerService } from './shift-drawer.service';
import { ShiftReportService } from './shift-report.service';

@Injectable()
export class ShiftsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly journal: OrderJournalService,
    private readonly drawers: ShiftDrawerService,
    private readonly reports: ShiftReportService,
  ) {}

  async getCurrentShift(ctx: RequestContext) {
    return this.prisma.shift.findFirst({
      where: { branchId: ctx.branchId, status: 'OPEN' },
    });
  }

  /// The open shift, with the debt money taken in it: a debt repaid in cash
  /// is cash in this drawer, though no order of this shift brought it.
  /// Extra fields only — a till that does not know them reads the shift as
  /// before.
  async currentShiftView(ctx: RequestContext) {
    const shift = await this.getCurrentShift(ctx);
    if (!shift) return shift;
    const rows = await this.prisma.debtPayment.groupBy({
      by: ['type'],
      where: { shiftId: shift.id },
      _sum: { amount: true },
    });
    const sum = (type: string) =>
      (rows.find((r) => r.type === type)?._sum.amount ?? new Prisma.Decimal(0)).toFixed(2);
    // Ожидаемые наличные (фаза 2 бухгалтерии): разбивка и итог, чтобы касса
    // показала их при закрытии. Тоже только новые поля.
    const drawer = await this.drawers.drawer(shift);
    return {
      ...shift,
      debtRepaidCash: sum('CASH'),
      debtRepaidCard: sum('CARD'),
      expectedCash: drawer.expectedCash,
      expectedCard: drawer.expectedCard,
      drawer,
    };
  }

  async openShift(ctx: RequestContext, dto: OpenShiftDto) {
    const existing = await this.getCurrentShift(ctx);
    if (existing) {
      httpFail(409, 'A shift is already open for this branch');
    }
    try {
      return await this.prisma.$transaction(async (tx) => {
        const shift = await tx.shift.create({
          data: {
            branchId: ctx.branchId,
            openedBy: ctx.userId,
            openingCash: dto.openingCash,
          },
        });
        await this.journal.record(tx, ctx, {
          action: 'shift.opened',
          amount: dto.openingCash,
          details: { shiftId: shift.id },
        });
        return shift;
      });
    } catch (err) {
      // The partial unique index shifts_one_open_per_branch caught a second
      // concurrent open that slipped past the check above — same outcome.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        httpFail(409, 'A shift is already open for this branch');
      }
      throw err;
    }
  }

  async closeShift(ctx: RequestContext, dto: CloseShiftDto) {
    const shift = await this.getCurrentShift(ctx);
    if (!shift) {
      httpFail(404, 'No open shift for this branch');
    }

    const unfinishedOrders = await this.prisma.order.count({
      where: {
        shiftId: shift!.id,
        orderStatus: { notIn: ['CLOSED', 'CANCELLED'] },
      },
    });
    if (unfinishedOrders > 0) {
      httpFail(400, `${unfinishedOrders} order(s) in this shift are still open — pay/close or cancel them first`);
    }

    const closed = await this.prisma.$transaction(async (tx) => {
      // Сверка смены (Rasul, 8 Dec 2026): сколько должно быть по системе
      // считается по окну смены, которое кончается сейчас, в той же
      // транзакции, и пишется на смену одним UPDATE вместе с тем, что
      // пересчитал кассир. Разница = пересчитано − ожидаемое: минус —
      // недостача, плюс — излишек. Итог терминала необязателен (касса без
      // карт его не вводит, старая касса не знает поля): без него разницы по
      // карте нет, а не «ноль».
      const closedAt = new Date();
      const drawer = await this.drawers.drawer({ ...shift!, closedAt }, tx);
      const cashDifference = new Prisma.Decimal(dto.closingCash).sub(drawer.expectedCash).toFixed(2);
      const counted = dto.countedCard;
      const cardDifference =
        counted == null ? null : new Prisma.Decimal(counted).sub(drawer.expectedCard).toFixed(2);
      const closed = await tx.shift.update({
        where: { id: shift!.id },
        data: {
          closedBy: ctx.userId,
          closedAt,
          closingCash: dto.closingCash,
          notes: dto.notes,
          status: 'CLOSED',
          expectedCash: drawer.expectedCash,
          expectedCard: drawer.expectedCard,
          countedCard: counted ?? null,
          cashDifference,
          cardDifference,
        },
      });
      await this.journal.record(tx, ctx, {
        action: 'shift.closed',
        amount: dto.closingCash,
        details: {
          shiftId: shift!.id,
          notes: dto.notes ?? null,
          expectedCash: drawer.expectedCash,
          cashDifference,
          expectedCard: drawer.expectedCard,
          countedCard: counted == null ? null : new Prisma.Decimal(counted).toFixed(2),
          cardDifference,
        },
      });
      return { ...closed, drawer, expectedCash: drawer.expectedCash, cashDifference, expectedCard: drawer.expectedCard, cardDifference };
    });

    // Отчёт о смене на бумагу (Расул, 16 дек 2026). После транзакции и без
    // await: смену закрывает не принтер. Нет ленты, выключен, не настроен —
    // смена всё равно закрыта, а не повисла открытой с чужой выручкой на
    // кассире. Ошибки печати уходят в журнал бокса.
    void this.reports.print(closed.id);

    return closed;
  }
}

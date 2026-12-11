import { ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { CashTransfer, Prisma } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service';
import { httpFail } from '../../common/utils/http-fail';
import { ZERO } from '../../common/utils/money';
import { RequestContext } from '../../common/types/request-context';
import { hasPermission } from '../../common/guards/permission.guard';
import { OrderJournalService } from '../order-journal/order-journal.service';
import { ShiftDrawerService } from '../shifts/shift-drawer.service';
import { CashTransferQueryDto, CreateCashTransferDto, DecideCashTransferDto } from './dto/cash-desk.dto';

/** Перевод уже ушёл из источника: ждёт или принят. */
const OUT_STATUSES = ['PENDING', 'ACCEPTED'];

/**
 * Кассы филиала и переводы между ними (Rasul, 11 Dec 2026).
 *
 * Ящик смены — главная касса (в API её id — null). Остальные кассы заводит
 * владелец в кабинете (cash_desks, только облако); у каждой ответственный.
 *
 * Баланс кассы:
 *   внесения − расходы − авансы − изъятия (cash_movements с этой кассой)
 *   + принятые переводы в неё − переводы из неё (ждущие и принятые)
 *   − расходы бухгалтерии, оплаченные из неё (expenses.cash_desk_id).
 *
 * Перевод: деньги уходят из источника сразу, в получатель приходят, когда
 * ответственный принял. Отказ или отмена — деньги остались в источнике.
 * Строка меняется один раз: из PENDING в итог.
 */
@Injectable()
export class CashDesksService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly journal: OrderJournalService,
    private readonly drawers: ShiftDrawerService,
  ) {}

  /** Кассы с балансом, плюс ящик открытой смены первой строкой. */
  async list(ctx: RequestContext) {
    const desks = await this.prisma.cashDesk.findMany({
      where: { branchId: ctx.branchId, archivedAt: null },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
    });
    const ids = desks.map((d) => d.id);
    const [moves, outs, ins, pendingIns, expenses, shift] = await Promise.all([
      this.prisma.cashMovement.groupBy({
        by: ['cashDeskId', 'type'],
        where: { branchId: ctx.branchId, cashDeskId: { in: ids } },
        _sum: { amount: true },
      }),
      this.prisma.cashTransfer.groupBy({
        by: ['fromDeskId'],
        where: { branchId: ctx.branchId, fromDeskId: { in: ids }, status: { in: OUT_STATUSES } },
        _sum: { amount: true },
      }),
      this.prisma.cashTransfer.groupBy({
        by: ['toDeskId'],
        where: { branchId: ctx.branchId, toDeskId: { in: ids }, status: 'ACCEPTED' },
        _sum: { amount: true },
      }),
      this.prisma.cashTransfer.groupBy({
        by: ['toDeskId'],
        where: { branchId: ctx.branchId, status: 'PENDING' },
        _sum: { amount: true },
        _count: { _all: true },
      }),
      this.prisma.expense.groupBy({
        by: ['cashDeskId'],
        where: { branchId: ctx.branchId, cashDeskId: { in: ids }, deletedAt: null },
        _sum: { amount: true },
      }),
      this.prisma.shift.findFirst({ where: { branchId: ctx.branchId, status: 'OPEN' } }),
    ]);
    const names = await this.namesOf(desks.map((d) => d.holderUserId));
    const sum = (v: Prisma.Decimal | null | undefined) => v ?? ZERO;

    const rows = desks.map((d) => {
      const mv = (type: string) => sum(moves.find((m) => m.cashDeskId === d.id && m.type === type)?._sum.amount);
      const balance = mv('CASH_IN')
        .sub(mv('EXPENSE'))
        .sub(mv('SALARY_ADVANCE'))
        .sub(mv('CASH_OUT'))
        .add(sum(ins.find((x) => x.toDeskId === d.id)?._sum.amount))
        .sub(sum(outs.find((x) => x.fromDeskId === d.id)?._sum.amount))
        .sub(sum(expenses.find((x) => x.cashDeskId === d.id)?._sum.amount));
      const pending = pendingIns.find((x) => x.toDeskId === d.id);
      return {
        id: d.id,
        name: d.name,
        kind: d.kind,
        holderUserId: d.holderUserId,
        holderName: d.holderUserId ? (names.get(d.holderUserId) ?? null) : null,
        mine: d.holderUserId === ctx.userId,
        balance: balance.toFixed(2),
        pendingIn: sum(pending?._sum.amount).toFixed(2),
        pendingInCount: pending?._count._all ?? 0,
      };
    });
    const drawerPending = pendingIns.find((x) => x.toDeskId === null);
    return {
      drawer: {
        id: null,
        shiftId: shift?.id ?? null,
        open: !!shift,
        balance: shift ? (await this.drawers.drawer(shift)).expectedCash : null,
        pendingIn: sum(drawerPending?._sum.amount).toFixed(2),
        pendingInCount: drawerPending?._count._all ?? 0,
      },
      desks: rows,
    };
  }

  async transfers(ctx: RequestContext, query: CashTransferQueryDto) {
    const where: Prisma.CashTransferWhereInput = { branchId: ctx.branchId };
    if (query.status) where.status = query.status;
    if (query.deskId) where.OR = [{ fromDeskId: query.deskId }, { toDeskId: query.deskId }];
    const rows = await this.prisma.cashTransfer.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: query.limit ?? 100,
    });
    const [names, desks] = await Promise.all([
      this.namesOf(rows.flatMap((r) => [r.createdBy, r.decidedBy])),
      this.prisma.cashDesk.findMany({ where: { branchId: ctx.branchId }, select: { id: true, name: true, holderUserId: true } }),
    ]);
    const deskOf = new Map(desks.map((d) => [d.id, d]));
    const mayDecideAll = await hasPermission(this.prisma, ctx, 'accounting.manage');
    return rows.map((r) => ({
      ...view(r),
      fromName: r.fromDeskId ? (deskOf.get(r.fromDeskId)?.name ?? null) : null,
      toName: r.toDeskId ? (deskOf.get(r.toDeskId)?.name ?? null) : null,
      createdByName: r.createdBy ? (names.get(r.createdBy) ?? null) : null,
      decidedByName: r.decidedBy ? (names.get(r.decidedBy) ?? null) : null,
      // Что может этот человек: принять/отказать — ответственный получателя
      // (в ящик — тот, кто за кассой), отменить — автор; бухгалтерия — всё.
      canDecide:
        r.status === 'PENDING' &&
        (mayDecideAll || (r.toDeskId ? deskOf.get(r.toDeskId)?.holderUserId === ctx.userId || !deskOf.get(r.toDeskId)?.holderUserId : true)),
      canCancel: r.status === 'PENDING' && (mayDecideAll || r.createdBy === ctx.userId),
    }));
  }

  async create(ctx: RequestContext, dto: CreateCashTransferDto) {
    if (dto.id) {
      const same = await this.prisma.cashTransfer.findUnique({ where: { id: dto.id } });
      if (same) {
        if (same.branchId !== ctx.branchId) httpFail(409, 'This id is taken by another transfer');
        return view(same);
      }
    }
    const fromDeskId = dto.fromDeskId ?? null;
    const toDeskId = dto.toDeskId ?? null;
    if (!fromDeskId && !toDeskId) httpFail(400, 'A transfer goes to or from a cash desk, not from the drawer to itself');
    if (fromDeskId && fromDeskId === toDeskId) httpFail(400, 'A transfer goes somewhere else');
    const from = fromDeskId ? await this.desk(ctx, fromDeskId) : null;
    if (toDeskId) await this.desk(ctx, toDeskId);
    const shift = from ? null : await this.openShift(ctx);
    const amount = new Prisma.Decimal(dto.amount);

    // Из кассы не отдают больше, чем в ней есть. Ящик считает кассир при
    // закрытии смены — здесь его не держим.
    if (from) {
      await this.mayHandle(ctx, from.holderUserId, 'Only the person who holds this cash desk sends money from it');
      const left = (await this.list(ctx)).desks.find((d) => d.id === from.id)!;
      if (amount.gt(new Prisma.Decimal(left.balance))) httpFail(409, `Not enough money in this cash desk: ${left.balance}`);
    }

    return this.prisma.$transaction(async (tx) => {
      const row = await tx.cashTransfer.create({
        data: {
          ...(dto.id ? { id: dto.id } : {}),
          branchId: ctx.branchId,
          fromDeskId,
          fromShiftId: shift?.id ?? null,
          toDeskId,
          amount,
          comment: dto.comment?.trim() || null,
          createdBy: ctx.userId,
        },
      });
      await this.journal.record(tx, ctx, {
        action: 'cash.transfer',
        amount: row.amount,
        details: { id: row.id, fromDeskId, toDeskId, fromShiftId: row.fromShiftId },
      });
      return view(row);
    });
  }

  async accept(ctx: RequestContext, id: string, dto: DecideCashTransferDto) {
    const row = await this.pending(ctx, id, 'ACCEPTED');
    if ('done' in row) return row.done;
    const t = row.t;
    if (t.toDeskId) {
      const to = await this.prisma.cashDesk.findFirst({ where: { id: t.toDeskId, branchId: ctx.branchId } });
      await this.mayHandle(ctx, to?.holderUserId ?? null, 'Only the person who holds this cash desk accepts money into it');
    }
    // В ящик — в смену, открытую сейчас: деньги легли в сегодняшний ящик.
    const shift = t.toDeskId ? null : await this.openShift(ctx);
    return this.decide(ctx, t, 'ACCEPTED', { toShiftId: shift?.id ?? null }, dto.comment);
  }

  async reject(ctx: RequestContext, id: string, dto: DecideCashTransferDto) {
    const row = await this.pending(ctx, id, 'REJECTED');
    if ('done' in row) return row.done;
    const t = row.t;
    if (t.toDeskId) {
      const to = await this.prisma.cashDesk.findFirst({ where: { id: t.toDeskId, branchId: ctx.branchId } });
      await this.mayHandle(ctx, to?.holderUserId ?? null, 'Only the person who holds this cash desk turns money away');
    }
    await this.drawerStillOpen(t);
    return this.decide(ctx, t, 'REJECTED', {}, dto.comment);
  }

  async cancel(ctx: RequestContext, id: string, dto: DecideCashTransferDto) {
    const row = await this.pending(ctx, id, 'CANCELLED');
    if ('done' in row) return row.done;
    const t = row.t;
    if (t.createdBy !== ctx.userId && !(await hasPermission(this.prisma, ctx, 'accounting.manage'))) {
      throw new ForbiddenException('Only who sent the money calls it back');
    }
    await this.drawerStillOpen(t);
    return this.decide(ctx, t, 'CANCELLED', {}, dto.comment);
  }

  // ----------------------------------------------------------------------

  /** Перевод, который ещё ждёт; повтор того же решения — тот же ответ. */
  private async pending(ctx: RequestContext, id: string, want: string): Promise<{ t: CashTransfer } | { done: ReturnType<typeof view> }> {
    const t = await this.prisma.cashTransfer.findUnique({ where: { id } });
    if (!t || t.branchId !== ctx.branchId) throw new NotFoundException('Transfer not found');
    if (t.status === want) return { done: view(t) };
    if (t.status !== 'PENDING') httpFail(409, `This transfer is already ${t.status.toLowerCase()}`);
    return { t };
  }

  private async decide(ctx: RequestContext, t: CashTransfer, status: string, extra: Prisma.CashTransferUpdateManyMutationInput, comment?: string) {
    return this.prisma.$transaction(async (tx) => {
      // Только из PENDING: два решения разом — второе не пройдёт.
      const n = await tx.cashTransfer.updateMany({
        where: { id: t.id, status: 'PENDING' },
        data: { status, decidedBy: ctx.userId, decidedAt: new Date(), ...extra },
      });
      if (n.count === 0) httpFail(409, 'This transfer has just been decided by someone else');
      const row = await tx.cashTransfer.findUniqueOrThrow({ where: { id: t.id } });
      await this.journal.record(tx, ctx, {
        action: 'cash.transfer_decided',
        amount: row.amount,
        details: { id: row.id, status, comment: comment?.trim() || null },
      });
      return view(row);
    });
  }

  /**
   * Деньги из ящика вернуть можно, пока его смена открыта: ящик закрытой
   * смены уже пересчитан. После — принять и отправить обратно переводом.
   */
  private async drawerStillOpen(t: CashTransfer) {
    if (t.fromDeskId || !t.fromShiftId) return;
    const s = await this.prisma.shift.findUnique({ where: { id: t.fromShiftId }, select: { status: true } });
    if (s && s.status !== 'OPEN') httpFail(409, 'The shift this money left is closed — accept it and send it back');
  }

  /** Касса без ответственного — любая с правом денег; с ответственным — он или бухгалтерия. */
  private async mayHandle(ctx: RequestContext, holder: string | null, message: string) {
    if (!holder || holder === ctx.userId) return;
    if (await hasPermission(this.prisma, ctx, 'accounting.manage')) return;
    throw new ForbiddenException(message);
  }

  private async desk(ctx: RequestContext, id: string) {
    const d = await this.prisma.cashDesk.findFirst({ where: { id, branchId: ctx.branchId, archivedAt: null } });
    if (!d) httpFail(400, 'No such cash desk in this cafe');
    return d!;
  }

  private async openShift(ctx: RequestContext) {
    const s = await this.prisma.shift.findFirst({ where: { branchId: ctx.branchId, status: 'OPEN' } });
    if (!s) httpFail(409, 'No open shift — open a shift first');
    return s!;
  }

  private async namesOf(ids: (string | null)[]) {
    const unique = [...new Set(ids.filter((id): id is string => !!id))];
    if (unique.length === 0) return new Map<string, string | null>();
    const users = await this.prisma.user.findMany({ where: { id: { in: unique } }, select: { id: true, username: true, phone: true } });
    return new Map(users.map((u) => [u.id, u.username ?? u.phone ?? null]));
  }
}

function view(r: CashTransfer) {
  return {
    id: r.id,
    branchId: r.branchId,
    fromDeskId: r.fromDeskId,
    fromShiftId: r.fromShiftId,
    toDeskId: r.toDeskId,
    toShiftId: r.toShiftId,
    amount: r.amount.toFixed(2),
    comment: r.comment,
    status: r.status,
    createdBy: r.createdBy,
    decidedBy: r.decidedBy,
    decidedAt: r.decidedAt,
    createdAt: r.createdAt,
  };
}

import { Injectable, NotFoundException } from '@nestjs/common';
import { CashMovement, Prisma, Shift } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service';
import { httpFail } from '../../common/utils/http-fail';
import { ZERO } from '../../common/utils/money';
import { RequestContext } from '../../common/types/request-context';
import { OrderJournalService } from '../order-journal/order-journal.service';
import { roleNamesOf, staffRoleSelect } from '../../common/staff-roles';
import { ShiftDrawerService } from '../shifts/shift-drawer.service';
import {
  CASH_MOVEMENT_TYPES,
  CashMovementQueryDto,
  CreateCashMovementDto,
  ReverseCashMovementDto,
} from './dto/cash-movement.dto';

/**
 * Деньги из кассы и в кассу не за заказ («Бухгалтерия», фаза 2, Rasul,
 * 8 Dec 2026): расход из кассы, аванс сотруднику, внесение, изъятие.
 *
 * Всё — в открытую смену: ящик принадлежит смене, и закрытие смены считает
 * ожидаемые наличные по её строкам (ShiftDrawerService). Работает без
 * интернета: строка пишется на боксе и уходит в облако синком.
 *
 * Строка не меняется и не удаляется (sync contract R10, `APPEND_ONLY` на
 * облаке). Ошибка исправляется сторно: та же сумма с обратным знаком, тот же
 * вид, `reversal_of` на исправляемую строку, в смену, открытую сейчас — деньги
 * возвращаются в сегодняшний ящик.
 */
@Injectable()
export class CashMovementsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly journal: OrderJournalService,
    private readonly drawers: ShiftDrawerService,
  ) {}

  async create(ctx: RequestContext, dto: CreateCashMovementDto) {
    // Повтор того же запроса (обрыв связи после записи) — та же строка.
    if (dto.id) {
      const same = await this.prisma.cashMovement.findUnique({ where: { id: dto.id } });
      if (same) return this.replay(ctx, same);
    }
    // Из кассы (не из ящика) — смена не нужна: касса живёт сама по себе.
    const desk = dto.cashDeskId ? await this.deskOfThisCafe(ctx, dto.cashDeskId) : null;
    const shift = desk ? null : await this.openShift(ctx);

    let staffId: string | null = null;
    if (dto.type === 'SALARY_ADVANCE') {
      if (!dto.staffId) httpFail(400, 'An advance names who gets it (staffId)');
      staffId = await this.staffOfThisCafe(ctx, dto.staffId);
    } else if (dto.staffId) {
      staffId = await this.staffOfThisCafe(ctx, dto.staffId);
    }

    try {
      return await this.prisma.$transaction(async (tx) => {
        const row = await tx.cashMovement.create({
          data: {
            ...(dto.id ? { id: dto.id } : {}),
            branchId: ctx.branchId,
            shiftId: shift?.id ?? null,
            cashDeskId: desk?.id ?? null,
            type: dto.type,
            amount: new Prisma.Decimal(dto.amount),
            comment: dto.comment,
            categoryId: dto.type === 'EXPENSE' ? (dto.categoryId ?? null) : null,
            staffId,
            createdBy: ctx.userId,
          },
        });
        await this.journal.record(tx, ctx, {
          action: 'cash.movement',
          amount: row.amount,
          details: { id: row.id, shiftId: shift?.id ?? null, cashDeskId: desk?.id ?? null, type: row.type, comment: row.comment, staffId },
        });
        return view(row);
      });
    } catch (err) {
      // Две одинаковые попытки разом: вторая видит первую.
      if (dto.id && isUniqueClash(err)) {
        const same = await this.prisma.cashMovement.findUnique({ where: { id: dto.id } });
        if (same) return this.replay(ctx, same);
      }
      throw err;
    }
  }

  async reverse(ctx: RequestContext, id: string, dto: ReverseCashMovementDto) {
    if (dto.id) {
      const same = await this.prisma.cashMovement.findUnique({ where: { id: dto.id } });
      if (same) {
        if (same.reversalOf !== id) httpFail(409, 'This id is taken by another movement');
        return this.replay(ctx, same);
      }
    }
    const original = await this.prisma.cashMovement.findUnique({ where: { id } });
    if (!original || original.branchId !== ctx.branchId) throw new NotFoundException('Cash movement not found');
    if (original.reversalOf) httpFail(400, 'A reversal is not reversed — record the movement again');
    const already = await this.prisma.cashMovement.findUnique({ where: { reversalOf: id } });
    if (already) httpFail(409, 'This movement is already reversed');
    // Сторно ложится туда же, откуда были деньги: в ту же кассу или в
    // сегодняшний ящик.
    const shift = original.cashDeskId ? null : await this.openShift(ctx);

    try {
      return await this.prisma.$transaction(async (tx) => {
        const row = await tx.cashMovement.create({
          data: {
            ...(dto.id ? { id: dto.id } : {}),
            branchId: ctx.branchId,
            shiftId: shift?.id ?? null,
            cashDeskId: original.cashDeskId,
            type: original.type,
            amount: original.amount.neg(),
            comment: dto.comment,
            categoryId: original.categoryId,
            staffId: original.staffId,
            reversalOf: original.id,
            createdBy: ctx.userId,
          },
        });
        await this.journal.record(tx, ctx, {
          action: 'cash.reversed',
          amount: row.amount,
          details: { id: row.id, reversalOf: original.id, shiftId: shift?.id ?? null, cashDeskId: original.cashDeskId, type: row.type, comment: row.comment },
        });
        return view(row);
      });
    } catch (err) {
      if (isUniqueClash(err)) httpFail(409, 'This movement is already reversed');
      throw err;
    }
  }

  /// The open shift's movements by default; another shift by id, or every
  /// shift in a time window. With totals per kind, and the drawer when the
  /// list is one shift's.
  async list(ctx: RequestContext, query: CashMovementQueryDto) {
    const byWindow = !query.shiftId && (query.from || query.to);
    let shift: Shift | null = null;
    const where: Prisma.CashMovementWhereInput = { branchId: ctx.branchId };
    if (query.cashDeskId) {
      where.cashDeskId = query.cashDeskId;
      if (query.from || query.to) {
        where.createdAt = { ...(query.from ? { gte: isoDate(query.from) } : {}), ...(query.to ? { lt: isoDate(query.to) } : {}) };
      }
    } else if (query.shiftId) {
      shift = await this.prisma.shift.findFirst({ where: { id: query.shiftId, branchId: ctx.branchId } });
      if (!shift) throw new NotFoundException('Shift not found');
      where.shiftId = shift.id;
    } else if (byWindow) {
      where.createdAt = { ...(query.from ? { gte: isoDate(query.from) } : {}), ...(query.to ? { lt: isoDate(query.to) } : {}) };
    } else {
      shift = await this.openShiftOrNull(ctx);
      if (!shift) return { shift: null, drawer: null, totals: emptyTotals(), movements: [] };
      where.shiftId = shift.id;
    }

    const [rows, sums] = await Promise.all([
      this.prisma.cashMovement.findMany({
        where: { ...where, ...(query.type ? { type: query.type } : {}) },
        orderBy: { createdAt: 'desc' },
        take: query.limit ?? 200,
      }),
      this.prisma.cashMovement.groupBy({ by: ['type'], where, _sum: { amount: true }, _count: { _all: true } }),
    ]);
    const reversed = new Set(
      (
        await this.prisma.cashMovement.findMany({
          where: { reversalOf: { in: rows.map((r) => r.id) } },
          select: { reversalOf: true },
        })
      ).map((r) => r.reversalOf),
    );
    const names = await this.namesOf(rows.flatMap((r) => [r.createdBy, r.staffId]));

    return {
      shift: shift ? { id: shift.id, status: shift.status, openedAt: shift.openedAt, closedAt: shift.closedAt } : null,
      drawer: shift ? await this.drawers.drawer(shift) : null,
      totals: Object.fromEntries(
        CASH_MOVEMENT_TYPES.map((t) => {
          const s = sums.find((x) => x.type === t);
          return [t, { amount: (s?._sum.amount ?? ZERO).toFixed(2), count: s?._count._all ?? 0 }];
        }),
      ),
      movements: rows.map((r) => ({
        ...view(r),
        staffName: r.staffId ? (names.get(r.staffId) ?? null) : null,
        createdByName: r.createdBy ? (names.get(r.createdBy) ?? null) : null,
        reversed: reversed.has(r.id),
      })),
    };
  }

  /// Staff of this branch for the advance picker: the same people the debt
  /// picker offers.
  async staff(ctx: RequestContext) {
    const users = await this.prisma.user.findMany({
      where: {
        isActive: true,
        isPlatformUser: false,
        tenantId: ctx.tenantId,
        userRoles: {
          some: {
            isActive: true,
            OR: [{ branchId: ctx.branchId }, { branchId: null, tenantId: ctx.tenantId }],
          },
        },
      },
      orderBy: { username: 'asc' },
      take: 300,
      select: { id: true, username: true, phone: true, userRoles: staffRoleSelect(ctx.branchId) },
    });
    // roles — коды ролей, необязательное поле с 1.1.28: «Айна · Официант».
    return users.map((u) => ({ id: u.id, name: u.username ?? u.phone, phone: u.phone, roles: roleNamesOf(u.userRoles) }));
  }

  /**
   * Статьи расхода облачной бухгалтерии (фаза 1), если они уже доехали до
   * бокса синком. Справочник облачный, и бокс может не иметь его вовсе — тогда
   * список пуст, и касса просит только комментарий.
   *
   * Колонки читаются из строки как JSON, а не перечисляются: бокс не обязан
   * знать, какую форму справочник примет в облаке, — нужны только id и имя.
   */
  async categories(ctx: RequestContext) {
    const [{ present }] = await this.prisma.$queryRaw<{ present: boolean }[]>`
      SELECT to_regclass('public.expense_categories') IS NOT NULL AS present`;
    if (!present) return [];
    const rows = await this.prisma.$queryRaw<{ j: Record<string, unknown> }[]>`
      SELECT to_jsonb(c) AS j FROM expense_categories c LIMIT 500`;
    const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
    return rows
      .map((r) => r.j)
      .filter((j) => (j.tenant_id == null || j.tenant_id === ctx.tenantId))
      .filter((j) => (j.branch_id == null || j.branch_id === ctx.branchId))
      .filter((j) => j.deleted_at == null && j.is_active !== false && j.archived_at == null)
      .map((j) => ({
        id: String(j.id),
        name: str(j.name) ?? str(j.name_ru) ?? str(j.name_tk) ?? str(j.name_en) ?? String(j.id),
        nameRu: str(j.name_ru),
        nameTk: str(j.name_tk),
        nameEn: str(j.name_en),
        nameTr: str(j.name_tr),
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  private replay(ctx: RequestContext, row: CashMovement) {
    if (row.branchId !== ctx.branchId) httpFail(409, 'This id is taken by another movement');
    return view(row);
  }

  private async openShiftOrNull(ctx: RequestContext) {
    return this.prisma.shift.findFirst({ where: { branchId: ctx.branchId, status: 'OPEN' } });
  }

  private async openShift(ctx: RequestContext) {
    const shift = await this.openShiftOrNull(ctx);
    if (!shift) httpFail(409, 'No open shift — open a shift first');
    return shift!;
  }

  private async deskOfThisCafe(ctx: RequestContext, id: string) {
    const desk = await this.prisma.cashDesk.findFirst({ where: { id, branchId: ctx.branchId, archivedAt: null } });
    if (!desk) httpFail(400, 'No such cash desk in this cafe');
    return desk!;
  }

  private async staffOfThisCafe(ctx: RequestContext, userId: string): Promise<string> {
    const user = await this.prisma.user.findFirst({
      where: { id: userId, tenantId: ctx.tenantId, isPlatformUser: false },
      select: { id: true },
    });
    if (!user) httpFail(400, 'No such staff member in this cafe');
    return user!.id;
  }

  private async namesOf(ids: (string | null)[]) {
    const unique = [...new Set(ids.filter((id): id is string => !!id))];
    if (unique.length === 0) return new Map<string, string | null>();
    const users = await this.prisma.user.findMany({
      where: { id: { in: unique } },
      select: { id: true, username: true, phone: true },
    });
    return new Map(users.map((u) => [u.id, u.username ?? u.phone ?? null]));
  }
}

function view(r: CashMovement) {
  return {
    id: r.id,
    branchId: r.branchId,
    shiftId: r.shiftId,
    type: r.type,
    amount: r.amount.toFixed(2),
    comment: r.comment,
    categoryId: r.categoryId,
    staffId: r.staffId,
    reversalOf: r.reversalOf,
    cashDeskId: r.cashDeskId,
    createdBy: r.createdBy,
    createdAt: r.createdAt,
  };
}

function emptyTotals() {
  return Object.fromEntries(CASH_MOVEMENT_TYPES.map((t) => [t, { amount: '0.00', count: 0 }]));
}

function isoDate(value: string): Date {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) httpFail(400, `Not a time: ${value}`);
  return d;
}

function isUniqueClash(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
}

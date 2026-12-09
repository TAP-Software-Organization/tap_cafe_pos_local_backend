import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service';

import { startOfDayIn } from '../reports/zoned-day';
import { StaffHoursService } from './staff-hours.service';
import type { AccountingScope } from './accounting-scope';
import { AccountingService } from './accounting.service';
import type { PayrollEntryDto, SalaryRateDto } from './payroll.dto';
import { addMonths, dateOf, fromCents, isRealDate, isRealMonth, lastDayOf, monthOf, toCents, todayIn, ymdOf } from './months';
import { accrue, piecesOf, settle, type EntryKind, type Rate, type RateKind } from './payroll';

type Tx = Prisma.TransactionClient;

/** Roles that are not on a payroll unless someone gives them a rate. */
const NOT_STAFF = new Set(['COMPANY_OWNER']);

/** An advance (or its reversal) as the payroll reads it. */
type AdvanceRow = { id: string; userId: string | null; amount: string; reversalOf: string | null; comment: string; createdAt: Date };

/**
 * «Бухгалтерия → Зарплата» (phase 3, 8 Dec 2026): rates, the month's payroll
 * of one branch, payouts and manual adjustments. Cloud-only tables (migration
 * 20261209100000_accounting_salaries); hours come from «Рабочее время»
 * (staff_presence, card #171) and advances from the till's cash_movements.
 *
 * How the money reaches the profit — decision of 8 Dec 2026, so nothing is
 * counted twice or missed:
 *   - a payout recorded here makes an expense of category «Зарплата»
 *     (PAYROLL) for the payroll month, in the same transaction; the profit
 *     reads it like any expense;
 *   - an advance paid at the till is NOT made into an expense: the profit
 *     reads it straight from cash_movements (SALARY_ADVANCE less reversals)
 *     into the same «Зарплата» line (ProfitService, `salaryAdvances`);
 *   - bonuses and deductions move no money: they change what is left to pay,
 *     and so the payout.
 * So a settled month costs the profit advances + payouts = what was earned.
 * Advances count in the month (cafe's calendar) the advance was given; a
 * reversal counts in the month of the advance it cancels.
 *
 * Reads are a fixed number of queries for the whole branch, never one per
 * person. Every write goes with its `accounting_events` row in one
 * transaction.
 */
@Injectable()
export class PayrollService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly accounting: AccountingService,
    private readonly hours: StaffHoursService,
  ) {}

  /**
   * The one branch a payroll is for: the branch in view; for a company owner
   * looking at the whole company, the one asked for, else the first.
   */
  branchOf(scope: AccountingScope, asked?: string | null): string {
    if (scope.branchId) {
      if (asked && asked !== scope.branchId) throw new BadRequestException('Unknown branch');
      return scope.branchId;
    }
    if (!scope.isCompany) throw new ForbiddenException('No branch');
    if (asked) {
      if (!scope.branches.some((b) => b.id === asked)) throw new BadRequestException('Unknown branch');
      return asked;
    }
    if (!scope.branches.length) throw new BadRequestException('The company has no branch yet');
    return scope.branches[0].id;
  }

  private tzOf(scope: AccountingScope, branchId: string) {
    return scope.branches.find((b) => b.id === branchId)?.timezone ?? scope.tz;
  }

  private monthIn(tz: string, month: string | undefined, now: Date) {
    const m = month || todayIn(tz, now).slice(0, 7);
    if (!isRealMonth(m)) throw new BadRequestException('Months are YYYY-MM');
    return monthOf(m);
  }

  /** The month's instants in the cafe's zone: [start, end). */
  private window(tz: string, month: string) {
    return {
      start: startOfDayIn(tz, new Date(`${month}T12:00:00Z`), 0),
      end: startOfDayIn(tz, new Date(`${addMonths(month, 1)}T12:00:00Z`), 0),
    };
  }

  // ---------------------------------------------------------------- read

  async payroll(scope: AccountingScope, q: { month?: string; branch?: string }, now = new Date()) {
    const branchId = this.branchOf(scope, q.branch);
    const tz = this.tzOf(scope, branchId);
    const month = this.monthIn(tz, q.month, now);
    const ym = month.slice(0, 7);
    const last = lastDayOf(month);
    const { start, end } = this.window(tz, month);

    const [sheet, rates, entries, advances] = await Promise.all([
      this.hours.month(branchId, ym, now),
      this.prisma.salaryRate.findMany({
        where: { tenantId: scope.tenantId, branchId, deletedAt: null },
        orderBy: [{ effectiveFrom: 'asc' }, { createdAt: 'asc' }],
      }),
      this.prisma.salaryEntry.findMany({
        where: { tenantId: scope.tenantId, branchId, periodMonth: dateOf(month) },
        orderBy: [{ onDate: 'asc' }, { createdAt: 'asc' }],
      }),
      this.advances([branchId], start, end),
    ]);

    // Everyone the month concerns, then the ones the branch has on staff.
    const ratesBy = groupBy(rates, (r) => r.userId);
    const entriesBy = groupBy(entries, (e) => e.userId);
    const advancesBy = groupBy(advances.filter((a) => a.userId), (a) => a.userId!);
    const hoursBy = new Map(sheet.staff.map((s) => [s.userId, s]));
    const ids = new Set<string>([...entriesBy.keys(), ...advancesBy.keys()]);
    for (const s of sheet.staff) if (s.totalMinutes > 0 || s.roles.some((r) => !NOT_STAFF.has(r))) ids.add(s.userId);
    for (const [userId, list] of ratesBy) {
      // A rate that pays in this month, or one set ahead for a later month.
      const pays = piecesOf(list.map(rateIn), month).some((p) => p.rate.kind !== 'NONE');
      if (pays || list.some((r) => ymdOf(r.effectiveFrom) > last)) ids.add(userId);
    }

    // Names of people the hours sheet does not list (left the branch, but
    // still has a rate, an advance or a payout this month): one query.
    const missing = [...ids].filter((id) => !hoursBy.has(id));
    const others = missing.length
      ? await this.prisma.user.findMany({ where: { id: { in: missing }, tenantId: scope.tenantId }, select: { id: true, username: true, phone: true } })
      : [];
    const otherBy = new Map(others.map((u) => [u.id, u]));
    // An advance for a uuid that is no user of this company is not shown.
    for (const id of missing) if (!otherBy.has(id)) ids.delete(id);

    const people = await this.accounting.names(entries.flatMap((e) => [e.createdBy, e.deletedBy]));
    const total = { accruedCents: 0, bonusCents: 0, deductionCents: 0, dueCents: 0, advanceCents: 0, paidCents: 0, leftCents: 0, minutes: 0 };

    const staff = [...ids].map((userId) => {
      const h = hoursBy.get(userId);
      const u = otherBy.get(userId);
      const myRates = ratesBy.get(userId) ?? [];
      const myEntries = entriesBy.get(userId) ?? [];
      const myAdvances = advancesBy.get(userId) ?? [];
      const live = myEntries.filter((e) => !e.deletedAt);
      const sum = (kind: EntryKind) => live.filter((e) => e.kind === kind).reduce((s, e) => s + toCents(e.amount), 0);
      const acc = accrue(myRates.map(rateIn), month, h?.days ?? {});
      const row = settle({
        accruedCents: acc.accruedCents,
        bonusCents: sum('BONUS'),
        deductionCents: sum('DEDUCTION'),
        advanceCents: myAdvances.reduce((s, a) => s + toCents(a.amount), 0),
        paidCents: sum('PAYOUT'),
      });
      for (const k of ['accruedCents', 'bonusCents', 'deductionCents', 'dueCents', 'advanceCents', 'paidCents', 'leftCents'] as const) total[k] += row[k];
      total.minutes += acc.minutes;
      // The rate on the last day of the month, or the first one set for later.
      const current = [...myRates].reverse().find((r) => ymdOf(r.effectiveFrom) <= last) ?? null;
      return {
        userId,
        name: h?.name ?? (u?.username || u?.phone || '—'),
        phone: h?.phone ?? u?.phone ?? null,
        roles: h?.roles ?? [],
        onStaff: !!h && h.roles.length > 0,
        rate: current ? rateOut(current) : null,
        rates: [...myRates].reverse().map(rateOut),
        pieces: acc.pieces.map((p) => ({
          rateId: p.rateId,
          kind: p.kind,
          rate: fromCents(p.rateCents),
          from: p.from,
          to: p.to,
          days: p.days,
          minutes: p.minutes,
          accrued: fromCents(p.accruedCents),
        })),
        minutes: acc.minutes,
        accrued: fromCents(row.accruedCents),
        bonuses: fromCents(row.bonusCents),
        deductions: fromCents(row.deductionCents),
        due: fromCents(row.dueCents),
        advances: fromCents(row.advanceCents),
        paid: fromCents(row.paidCents),
        left: fromCents(row.leftCents),
        entries: myEntries.map((e) => entryOut(e, people)),
        advanceRows: myAdvances.map((a) => ({
          id: a.id,
          amount: fromCents(toCents(a.amount)),
          reversalOf: a.reversalOf,
          comment: a.comment,
          createdAt: a.createdAt.toISOString(),
        })),
      };
    });
    staff.sort((a, b) => Number(!a.rate) - Number(!b.rate) || a.name.localeCompare(b.name, 'ru'));

    return {
      currency: 'TMT',
      month: ym,
      timezone: tz,
      branchId,
      branches: scope.branches.map((b) => ({ id: b.id, name: b.name })),
      staff,
      totals: {
        minutes: total.minutes,
        accrued: fromCents(total.accruedCents),
        bonuses: fromCents(total.bonusCents),
        deductions: fromCents(total.deductionCents),
        due: fromCents(total.dueCents),
        advances: fromCents(total.advanceCents),
        paid: fromCents(total.paidCents),
        left: fromCents(total.leftCents),
      },
    };
  }

  /**
   * SALARY_ADVANCE rows of the branches that belong to [start, end): the
   * advances given in it, and every reversal of one of them whenever it was
   * written — a reversal cancels its advance in the advance's month. The
   * reversal's own staff_id may be empty; the advance's is used. One query
   * on cash_movements_branch_created_idx.
   */
  advances(branchIds: string[], start: Date, end: Date): Promise<AdvanceRow[]> {
    if (!branchIds.length) return Promise.resolve([]);
    return this.prisma.$queryRaw<AdvanceRow[]>`
      SELECT m.id::text AS id, COALESCE(m.staff_id, o.staff_id)::text AS "userId", m.amount::text AS amount,
             m.reversal_of::text AS "reversalOf", m.comment, m.created_at AS "createdAt"
      FROM cash_movements m
      LEFT JOIN cash_movements o ON o.id = m.reversal_of
      WHERE m.branch_id = ANY(${branchIds}::uuid[]) AND m.type = 'SALARY_ADVANCE'
        -- A reversal comes after its advance (a day of slack for a box clock).
        AND m.created_at >= ${new Date(start.getTime() - 86_400_000)}
        AND COALESCE(o.created_at, m.created_at) >= ${start}
        AND COALESCE(o.created_at, m.created_at) < ${end}
      ORDER BY m.created_at`;
  }

  // ---------------------------------------------------------------- writes

  /** The branch a write goes to; branch staff never touch their own pay. */
  private async target(scope: AccountingScope, actor: string, userId: string, asked?: string) {
    const branchId = this.branchOf(scope, asked);
    if (!scope.isCompany && actor === userId) throw new ForbiddenException('Your own pay is kept by the company owner');
    const user = await this.prisma.user.findFirst({ where: { id: userId, tenantId: scope.tenantId }, select: { id: true, username: true, phone: true } });
    if (!user) throw new BadRequestException('No such employee in this company');
    return { branchId, name: user.username || user.phone || '' };
  }

  private event(tx: Tx, tenantId: string, entityType: string, entityId: string, action: string, actorId: string, before: unknown, after: unknown) {
    const json = (v: unknown) => (v == null ? Prisma.DbNull : (JSON.parse(JSON.stringify(v)) as Prisma.InputJsonValue));
    return tx.accountingEvent.create({ data: { tenantId, entityType, entityId, action, actorId, before: json(before), after: json(after) } });
  }

  /**
   * A retried create answers with the row it made (the client's `id`); two
   * at once — a double click — race on the key, and the loser reads the
   * winner's row.
   */
  private async once<T>(id: string | undefined, find: () => Promise<T | null>, make: () => Promise<T>, clash: string): Promise<T> {
    if (id) {
      const done = await find();
      if (done) return done;
    }
    try {
      return await make();
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        const done = id ? await find() : null;
        if (done) return done;
        throw new ConflictException(clash);
      }
      throw e;
    }
  }

  async createRate(scope: AccountingScope, actor: string, dto: SalaryRateDto) {
    // Rates are the cloud's (sync contract R11): one live rate per person per
    // day is a rule two writers could break offline. The box reads them.
    if (!scope.isCompany) throw new ForbiddenException('Salary rates are set in the cabinet');
    if (!isRealDate(dto.effectiveFrom)) throw new BadRequestException('Dates are YYYY-MM-DD');
    const kind = dto.kind as RateKind;
    const amount = kind === 'NONE' ? 0 : dto.amount ?? 0;
    if (kind !== 'NONE' && !(amount > 0)) throw new BadRequestException('Enter the amount');
    const { branchId } = await this.target(scope, actor, dto.userId, dto.branchId);
    const find = async () => {
      const r = await this.prisma.salaryRate.findUnique({ where: { id: dto.id! } });
      if (r && (r.tenantId !== scope.tenantId || r.userId !== dto.userId)) throw new BadRequestException('That id is taken');
      return r ? rateOut(r) : null;
    };
    return this.once(
      dto.id,
      find,
      () =>
        this.prisma.$transaction(async (tx) => {
          const row = await tx.salaryRate.create({
            data: {
              ...(dto.id ? { id: dto.id } : {}),
              tenantId: scope.tenantId,
              branchId,
              userId: dto.userId,
              kind,
              amount: new Prisma.Decimal(amount),
              effectiveFrom: dateOf(dto.effectiveFrom),
              comment: dto.comment ?? null,
              createdBy: actor,
            },
          });
          await this.event(tx, scope.tenantId, 'SALARY_RATE', row.id, 'CREATE', actor, null, rawRate(row));
          return rateOut(row);
        }),
      'A rate already starts on that day; delete it first',
    );
  }

  /** A rate set by mistake goes; the one before it runs on. */
  async deleteRate(scope: AccountingScope, actor: string, id: string) {
    if (!scope.isCompany) throw new ForbiddenException('Salary rates are set in the cabinet');
    return this.prisma.$transaction(async (tx) => {
      const before = await tx.salaryRate.findFirst({ where: { id, tenantId: scope.tenantId } });
      if (!before || !scope.branches.some((b) => b.id === before.branchId) || (scope.branchId && before.branchId !== scope.branchId)) {
        throw new NotFoundException('No such rate');
      }
      if (!scope.isCompany && before.userId === actor) throw new ForbiddenException('Your own pay is kept by the company owner');
      if (before.deletedAt) return { id, deleted: true };
      const row = await tx.salaryRate.update({ where: { id }, data: { deletedAt: new Date(), deletedBy: actor } });
      await this.event(tx, scope.tenantId, 'SALARY_RATE', id, 'DELETE', actor, rawRate(before), rawRate(row));
      return { id, deleted: true };
    });
  }

  /**
   * A payout, bonus or deduction for a month. A payout makes its «Зарплата»
   * expense in the same transaction — never one without the other.
   */
  async createEntry(scope: AccountingScope, actor: string, dto: PayrollEntryDto, now = new Date()) {
    const kind = dto.kind as EntryKind;
    const comment = dto.comment?.trim() || null;
    if (kind !== 'PAYOUT' && !comment) throw new BadRequestException('Say why');
    if (!isRealMonth(dto.month)) throw new BadRequestException('Months are YYYY-MM');
    const { branchId, name } = await this.target(scope, actor, dto.userId, dto.branchId);
    const onDate = dto.date ?? todayIn(this.tzOf(scope, branchId), now);
    if (!isRealDate(onDate)) throw new BadRequestException('Dates are YYYY-MM-DD');
    const month = monthOf(dto.month);
    const find = async () => {
      const r = await this.prisma.salaryEntry.findUnique({ where: { id: dto.id! } });
      if (r && (r.tenantId !== scope.tenantId || r.userId !== dto.userId || r.kind !== kind)) throw new BadRequestException('That id is taken');
      return r ? entryOut(r, new Map()) : null;
    };
    if (kind === 'PAYOUT') await this.accounting.ensureDefaults(scope.tenantId);
    return this.once(
      dto.id,
      find,
      () =>
        this.prisma.$transaction(async (tx) => {
          let expenseId: string | null = null;
          if (kind === 'PAYOUT') {
            // The company's «Зарплата» — even archived, a payout is payroll.
            const cat = await tx.expenseCategory.findFirst({ where: { tenantId: scope.tenantId, code: 'PAYROLL' }, select: { id: true } });
            // On the box the category comes from the cloud; until it has, a
            // payout waits (the rest of «Зарплата» works).
            if (!cat) throw new ConflictException('No «Зарплата» category yet: it comes from the cabinet with sync');
            const expense = await tx.expense.create({
              data: {
                tenantId: scope.tenantId,
                branchId,
                categoryId: cat.id,
                amount: new Prisma.Decimal(dto.amount),
                paidOn: dateOf(onDate),
                periodMonth: dateOf(month),
                comment: `${name}${comment ? ` — ${comment}` : ''}`.slice(0, 500),
                createdBy: actor,
              },
            });
            expenseId = expense.id;
            await this.event(tx, scope.tenantId, 'EXPENSE', expense.id, 'CREATE', actor, null, { branchId, categoryId: cat.id, amount: dto.amount, paidOn: onDate, periodMonth: dto.month, salaryEntryId: dto.id ?? null });
          }
          const row = await tx.salaryEntry.create({
            data: {
              ...(dto.id ? { id: dto.id } : {}),
              tenantId: scope.tenantId,
              branchId,
              userId: dto.userId,
              periodMonth: dateOf(month),
              kind,
              amount: new Prisma.Decimal(dto.amount),
              onDate: dateOf(onDate),
              comment,
              expenseId,
              createdBy: actor,
            },
          });
          await this.event(tx, scope.tenantId, 'SALARY_ENTRY', row.id, 'CREATE', actor, null, rawEntry(row));
          return entryOut(row, new Map());
        }),
      'That entry is already recorded',
    );
  }

  private async ownEntry(tx: Tx, scope: AccountingScope, actor: string, id: string) {
    const row = await tx.salaryEntry.findFirst({ where: { id, tenantId: scope.tenantId } });
    if (!row || !scope.branches.some((b) => b.id === row.branchId) || (scope.branchId && row.branchId !== scope.branchId)) {
      throw new NotFoundException('No such entry');
    }
    if (!scope.isCompany && row.userId === actor) throw new ForbiddenException('Your own pay is kept by the company owner');
    return row;
  }

  /** Soft delete; a payout takes its expense with it. Again is a no-op. */
  async deleteEntry(scope: AccountingScope, actor: string, id: string) {
    return this.prisma.$transaction(async (tx) => {
      const before = await this.ownEntry(tx, scope, actor, id);
      if (before.deletedAt) return { id, deleted: true };
      const at = new Date();
      const row = await tx.salaryEntry.update({ where: { id }, data: { deletedAt: at, deletedBy: actor } });
      await this.event(tx, scope.tenantId, 'SALARY_ENTRY', id, 'DELETE', actor, rawEntry(before), rawEntry(row));
      if (before.expenseId) {
        const e = await tx.expense.update({ where: { id: before.expenseId }, data: { deletedAt: at, deletedBy: actor } });
        await this.event(tx, scope.tenantId, 'EXPENSE', e.id, 'DELETE', actor, { branchId: e.branchId }, { branchId: e.branchId, deletedAt: at, salaryEntryId: id });
      }
      return { id, deleted: true };
    });
  }

  async restoreEntry(scope: AccountingScope, actor: string, id: string) {
    return this.prisma.$transaction(async (tx) => {
      const before = await this.ownEntry(tx, scope, actor, id);
      if (!before.deletedAt) return { id, deleted: false };
      const row = await tx.salaryEntry.update({ where: { id }, data: { deletedAt: null, deletedBy: null } });
      await this.event(tx, scope.tenantId, 'SALARY_ENTRY', id, 'RESTORE', actor, rawEntry(before), rawEntry(row));
      if (before.expenseId) {
        const e = await tx.expense.update({ where: { id: before.expenseId }, data: { deletedAt: null, deletedBy: null, updatedBy: actor } });
        await this.event(tx, scope.tenantId, 'EXPENSE', e.id, 'RESTORE', actor, { branchId: e.branchId }, { branchId: e.branchId, salaryEntryId: id });
      }
      return { id, deleted: false };
    });
  }
}

// ---------------------------------------------------------------- shapes

type RateRow = Prisma.SalaryRateGetPayload<object>;
type EntryRow = Prisma.SalaryEntryGetPayload<object>;

const rateIn = (r: RateRow): Rate => ({ id: r.id, kind: r.kind as RateKind, amountCents: toCents(r.amount), effectiveFrom: ymdOf(r.effectiveFrom) });

function rawRate(r: RateRow) {
  return { branchId: r.branchId, userId: r.userId, kind: r.kind, amount: Number(r.amount), effectiveFrom: ymdOf(r.effectiveFrom), comment: r.comment, deletedAt: r.deletedAt };
}

function rateOut(r: RateRow) {
  return { id: r.id, userId: r.userId, kind: r.kind as RateKind, amount: Number(r.amount), effectiveFrom: ymdOf(r.effectiveFrom), comment: r.comment, createdAt: r.createdAt };
}

function rawEntry(e: EntryRow) {
  return {
    branchId: e.branchId,
    userId: e.userId,
    kind: e.kind,
    amount: Number(e.amount),
    month: ymdOf(e.periodMonth).slice(0, 7),
    date: ymdOf(e.onDate),
    comment: e.comment,
    expenseId: e.expenseId,
    deletedAt: e.deletedAt,
  };
}

function entryOut(e: EntryRow, people: Map<string, string>) {
  return {
    id: e.id,
    userId: e.userId,
    kind: e.kind as EntryKind,
    amount: Number(e.amount),
    month: ymdOf(e.periodMonth).slice(0, 7),
    date: ymdOf(e.onDate),
    comment: e.comment,
    expenseId: e.expenseId,
    createdBy: e.createdBy,
    createdByName: e.createdBy ? people.get(e.createdBy) ?? null : null,
    createdAt: e.createdAt,
    deletedAt: e.deletedAt,
    deletedByName: e.deletedBy ? people.get(e.deletedBy) ?? null : null,
  };
}

function groupBy<T>(rows: T[], key: (r: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const r of rows) {
    const k = key(r);
    const list = out.get(k) ?? [];
    list.push(r);
    out.set(k, list);
  }
  return out;
}

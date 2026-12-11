import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service';
import type { RequestContext } from '../../common/types/request-context';

import { AccountingScope, branchForWrite, canTouch, scopeOf } from './accounting-scope';
import type { CategoryDto, ExpenseDto, TemplateDto, UpdateCategoryDto, UpdateExpenseDto, UpdateTemplateDto } from './accounting.dto';
import { dateOf, isRealDate, monthOf, todayIn, ymdOf } from './months';
import { generateRecurring } from './recurring';

/**
 * The company's default expense categories, seeded on first read (8 Dec 2026).
 * `code` keeps them apart from the owner's own and makes the seeding safe to
 * repeat; the names are only a start — the owner may rename them.
 */
export const DEFAULT_CATEGORIES: { code: string; nameRu: string; nameTm: string; nameEn: string; accrual: boolean }[] = [
  { code: 'RENT', nameRu: 'Аренда', nameTm: 'Kärende', nameEn: 'Rent', accrual: true },
  { code: 'UTILITIES', nameRu: 'Коммунальные', nameTm: 'Kommunal hyzmatlar', nameEn: 'Utilities', accrual: true },
  { code: 'TAXES', nameRu: 'Налоги', nameTm: 'Salgytlar', nameEn: 'Taxes', accrual: false },
  // Things bought outside the warehouse (cleaning, packaging, small kit).
  // Goods received through «Склад → Приход» are already in the cost of the
  // dishes sold; booked here as well they would be counted twice.
  { code: 'PURCHASES', nameRu: 'Закупки', nameTm: 'Satyn alyşlar', nameEn: 'Purchases', accrual: false },
  { code: 'PAYROLL', nameRu: 'Зарплата', nameTm: 'Aýlyk', nameEn: 'Payroll', accrual: false },
  { code: 'OTHER', nameRu: 'Прочее', nameTm: 'Beýlekiler', nameEn: 'Other', accrual: false },
];

type Tx = Prisma.TransactionClient;
type EntityType = 'EXPENSE' | 'TEMPLATE' | 'CATEGORY';

const money = (d: Prisma.Decimal | number | string) => Number(d);
const MAX_LIST = 1000;

/**
 * «Бухгалтерия» phase 1: expense categories, expenses and recurring templates.
 * Cloud-only tables (migration 20261208200000_accounting). Every change is
 * written with its `accounting_events` row in one transaction, so the trail
 * and the data cannot part.
 */
@Injectable()
export class AccountingService {
  constructor(private readonly prisma: PrismaService) {}

  /** Who is asking and what they look at; one query for the company's branches. */
  async scope(ctx: RequestContext): Promise<AccountingScope> {
    const b = await this.prisma.branch.findUnique({
      where: { id: ctx.branchId },
      select: { id: true, name: true, timezone: true, dayStartMinutes: true },
    });
    return scopeOf(ctx, b ? { id: b.id, name: b.name, timezone: b.timezone ?? 'Asia/Ashgabat', dayStartMinutes: b.dayStartMinutes } : null);
  }

  /**
   * Recurring rows owed up to this month, for this branch's templates only: a
   * company-wide template's months are the cloud's to make (a box may not
   * write a row of no branch). Same ids as the cloud's (recurring.ts).
   */
  generate(scope: AccountingScope, now = new Date()) {
    return generateRecurring(this.prisma, scope.tenantId, scope.tz, now, scope.branchIds);
  }

  private event(tx: Tx, tenantId: string, entityType: EntityType, entityId: string, action: string, actorId: string, before: unknown, after: unknown) {
    const json = (v: unknown) => (v == null ? Prisma.DbNull : (JSON.parse(JSON.stringify(v)) as Prisma.InputJsonValue));
    return tx.accountingEvent.create({ data: { tenantId, entityType, entityId, action, actorId, before: json(before), after: json(after) } });
  }

  // ------------------------------------------------------------ categories

  /**
   * On the box the categories are the cloud's (sync contract R11): the box
   * never seeds them — a second set made here would clash with the cloud's on
   * (tenant_id, code). They arrive with sync; until then the list is empty.
   */
  async ensureDefaults(_tenantId: string) {
    return;
  }

  async categories(scope: AccountingScope, withArchived = false) {
    await this.ensureDefaults(scope.tenantId);
    const rows = await this.prisma.expenseCategory.findMany({
      where: { tenantId: scope.tenantId, ...(withArchived ? {} : { archivedAt: null }) },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
    });
    return rows.map(categoryOut);
  }

  /** Categories are the company's, shared by every branch: the owner keeps them. */
  private ownerOnly(_scope: AccountingScope) {
    // Never on the box: categories are written in the cabinet only (R11).
    throw new ForbiddenException('Expense categories are kept by the company owner in the cabinet');
  }

  async createCategory(scope: AccountingScope, actor: string, dto: CategoryDto) {
    this.ownerOnly(scope);
    if (!dto.nameRu && !dto.nameTm && !dto.nameEn) throw new BadRequestException('Give the category a name');
    return this.prisma.$transaction(async (tx) => {
      const last = await tx.expenseCategory.aggregate({ where: { tenantId: scope.tenantId }, _max: { sortOrder: true } });
      const row = await tx.expenseCategory.create({
        data: {
          tenantId: scope.tenantId,
          name: baseName(dto)!,
          nameRu: dto.nameRu ?? null,
          nameTm: dto.nameTm ?? null,
          nameEn: dto.nameEn ?? null,
          accrual: dto.accrual ?? false,
          sortOrder: dto.sortOrder ?? (last._max.sortOrder ?? 0) + 10,
        },
      });
      await this.event(tx, scope.tenantId, 'CATEGORY', row.id, 'CREATE', actor, null, categoryOut(row));
      return categoryOut(row);
    });
  }

  async updateCategory(scope: AccountingScope, actor: string, id: string, dto: UpdateCategoryDto) {
    this.ownerOnly(scope);
    return this.prisma.$transaction(async (tx) => {
      const before = await tx.expenseCategory.findFirst({ where: { id, tenantId: scope.tenantId } });
      if (!before) throw new NotFoundException('No such category');
      const data: Prisma.ExpenseCategoryUpdateInput = {};
      if (dto.nameRu !== undefined) data.nameRu = dto.nameRu;
      if (dto.nameTm !== undefined) data.nameTm = dto.nameTm;
      if (dto.nameEn !== undefined) data.nameEn = dto.nameEn;
      if (dto.accrual !== undefined) data.accrual = dto.accrual;
      if (dto.sortOrder !== undefined) data.sortOrder = dto.sortOrder;
      if (dto.archived !== undefined) data.archivedAt = dto.archived ? before.archivedAt ?? new Date() : null;
      const names = {
        nameRu: dto.nameRu !== undefined ? dto.nameRu : before.nameRu,
        nameTm: dto.nameTm !== undefined ? dto.nameTm : before.nameTm,
        nameEn: dto.nameEn !== undefined ? dto.nameEn : before.nameEn,
      };
      const name = baseName(names);
      if (!name) throw new BadRequestException('Give the category a name');
      data.name = name;
      const row = await tx.expenseCategory.update({ where: { id }, data });
      const action = dto.archived === true && !before.archivedAt ? 'ARCHIVE' : dto.archived === false && before.archivedAt ? 'RESTORE' : 'UPDATE';
      await this.event(tx, scope.tenantId, 'CATEGORY', id, action, actor, categoryOut(before), categoryOut(row));
      return categoryOut(row);
    });
  }

  /** A category a new row may use: the company's and not archived. */
  private async liveCategory(tx: Tx, tenantId: string, id: string, current?: string) {
    const c = await tx.expenseCategory.findFirst({ where: { id, tenantId }, select: { id: true, archivedAt: true } });
    if (!c) throw new BadRequestException('Unknown category');
    // An archived category stays on the rows that already had it.
    if (c.archivedAt && c.id !== current) throw new BadRequestException('That category is archived');
  }

  // ------------------------------------------------------------ expenses

  /**
   * Expenses by the month they belong to (`from`/`to` YYYY-MM, both included;
   * default — this month). `branch`: a branch id or `company` (company-wide
   * only), for a company owner looking at the whole company.
   */
  async expenses(
    scope: AccountingScope,
    q: { from?: string; to?: string; categoryId?: string; branch?: string; deleted?: boolean; templateId?: string },
    now = new Date(),
  ) {
    await this.generate(scope, now);
    const thisMonth = monthOf(todayIn(scope.tz, now));
    const month = (v: string | undefined, fallback: string) => {
      if (!v) return fallback;
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(v)) throw new BadRequestException('Months are YYYY-MM');
      return `${v}-01`;
    };
    const from = month(q.from, thisMonth);
    const to = month(q.to, from > thisMonth ? from : thisMonth);
    if (from > to) throw new BadRequestException('The period starts after it ends');

    const where: Prisma.ExpenseWhereInput = {
      tenantId: scope.tenantId,
      periodMonth: { gte: dateOf(from), lte: dateOf(to) },
      deletedAt: q.deleted ? { not: null } : null,
      ...this.branchWhere(scope, q.branch),
      ...(q.categoryId ? { categoryId: q.categoryId } : {}),
      ...(q.templateId ? { templateId: q.templateId } : {}),
    };
    const [rows, sum] = await Promise.all([
      this.prisma.expense.findMany({
        where,
        orderBy: [{ periodMonth: 'desc' }, { paidOn: 'desc' }, { createdAt: 'desc' }],
        take: MAX_LIST,
        include: { category: true, branch: { select: { id: true, name: true } }, salaryEntry: { select: { id: true } } },
      }),
      this.prisma.expense.aggregate({ where, _sum: { amount: true }, _count: { _all: true } }),
    ]);
    const people = await this.names(rows.flatMap((r) => [r.createdBy, r.updatedBy, r.deletedBy]));
    return {
      from: from.slice(0, 7),
      to: to.slice(0, 7),
      total: money(sum._sum.amount ?? 0),
      count: sum._count._all,
      truncated: sum._count._all > rows.length,
      expenses: rows.map((r) => expenseOut(r, people)),
    };
  }

  /** The rows this person sees: their branch, or for an owner the branch in view / the one asked for. */
  private branchWhere(scope: AccountingScope, asked?: string): Prisma.ExpenseWhereInput {
    if (!scope.isCompany) return { branchId: scope.branchId };
    if (scope.branchId) return { branchId: scope.branchId };
    if (asked === 'company') return { branchId: null };
    if (asked) {
      if (!scope.branches.some((b) => b.id === asked)) throw new BadRequestException('Unknown branch');
      return { branchId: asked };
    }
    return {};
  }

  /** Users' names for a list, in one query (users are synced, so ids are plain). */
  async names(ids: (string | null)[]) {
    const uniq = [...new Set(ids.filter((x): x is string => !!x))];
    if (!uniq.length) return new Map<string, string>();
    const users = await this.prisma.user.findMany({ where: { id: { in: uniq } }, select: { id: true, username: true, phone: true } });
    return new Map(users.map((u) => [u.id, u.username || u.phone || '']));
  }

  async createExpense(scope: AccountingScope, actor: string, dto: ExpenseDto) {
    if (!isRealDate(dto.paidOn)) throw new BadRequestException('Dates are YYYY-MM-DD');
    const branchId = branchForWrite(scope, dto.branchId);
    const periodMonth = dto.periodMonth ? `${dto.periodMonth}-01` : monthOf(dto.paidOn);
    return this.prisma.$transaction(async (tx) => {
      // A retry of a create that already happened answers with that row.
      if (dto.id) {
        const done = await tx.expense.findUnique({ where: { id: dto.id }, include: { category: true, branch: { select: { id: true, name: true } } } });
        if (done) {
          if (done.tenantId !== scope.tenantId) throw new BadRequestException('That id is taken');
          return expenseOut(done, new Map());
        }
      }
      await this.liveCategory(tx, scope.tenantId, dto.categoryId);
      const row = await tx.expense.create({
        data: {
          ...(dto.id ? { id: dto.id } : {}),
          tenantId: scope.tenantId,
          branchId,
          categoryId: dto.categoryId,
          amount: new Prisma.Decimal(dto.amount),
          paidOn: dateOf(dto.paidOn),
          periodMonth: dateOf(periodMonth),
          comment: dto.comment ?? null,
          cashDeskId: await this.deskOf(tx, branchId, dto.cashDeskId),
          createdBy: actor,
        },
        include: { category: true, branch: { select: { id: true, name: true } } },
      });
      await this.event(tx, scope.tenantId, 'EXPENSE', row.id, 'CREATE', actor, null, rawExpense(row));
      return expenseOut(row, new Map());
    });
  }

  /** Касса этого филиала, живая; null — не сказано. Расход без филиала кассы не имеет. */
  private async deskOf(tx: Tx, branchId: string | null, deskId: string | null | undefined): Promise<string | null> {
    if (!deskId) return null;
    if (!branchId) throw new BadRequestException('A company-wide expense is not paid from a cash desk');
    const d = await tx.cashDesk.findFirst({ where: { id: deskId, branchId, archivedAt: null }, select: { id: true } });
    if (!d) throw new BadRequestException('No such cash desk in this branch');
    return d.id;
  }

  private async ownExpense(tx: Tx, scope: AccountingScope, id: string) {
    const row = await tx.expense.findFirst({ where: { id, tenantId: scope.tenantId }, include: { salaryEntry: { select: { id: true } } } });
    if (!row || !canTouch(scope, row.branchId)) throw new NotFoundException('No such expense');
    // A salary payout's expense moves only with its payout (PayrollService):
    // changed here alone, «Зарплата» and the profit would part.
    if (row.salaryEntry) throw new BadRequestException('This expense is a salary payout; change it in Payroll');
    const { salaryEntry: _, ...plain } = row;
    return plain;
  }

  async updateExpense(scope: AccountingScope, actor: string, id: string, dto: UpdateExpenseDto) {
    if (dto.paidOn && !isRealDate(dto.paidOn)) throw new BadRequestException('Dates are YYYY-MM-DD');
    return this.prisma.$transaction(async (tx) => {
      const before = await this.ownExpense(tx, scope, id);
      if (before.deletedAt) throw new BadRequestException('The expense is deleted; restore it first');
      const data: Prisma.ExpenseUncheckedUpdateInput = { updatedBy: actor };
      if (dto.branchId !== undefined) data.branchId = branchForWrite(scope, dto.branchId);
      if (dto.categoryId !== undefined) {
        await this.liveCategory(tx, scope.tenantId, dto.categoryId, before.categoryId);
        data.categoryId = dto.categoryId;
      }
      if (dto.amount !== undefined) data.amount = new Prisma.Decimal(dto.amount);
      if (dto.paidOn !== undefined) data.paidOn = dateOf(dto.paidOn);
      if (dto.periodMonth !== undefined) data.periodMonth = dateOf(`${dto.periodMonth}-01`);
      if (dto.comment !== undefined) data.comment = dto.comment;
      if (dto.cashDeskId !== undefined) {
        data.cashDeskId = await this.deskOf(tx, (data.branchId as string | null | undefined) ?? before.branchId, dto.cashDeskId);
      }
      const row = await tx.expense.update({ where: { id }, data, include: { category: true, branch: { select: { id: true, name: true } } } });
      await this.event(tx, scope.tenantId, 'EXPENSE', id, 'UPDATE', actor, rawExpense(before), rawExpense(row));
      return expenseOut(row, new Map());
    });
  }

  /** Soft delete; again is a no-op. A generated month stays gone: its row keeps the (template, month) key. */
  async deleteExpense(scope: AccountingScope, actor: string, id: string) {
    return this.prisma.$transaction(async (tx) => {
      const before = await this.ownExpense(tx, scope, id);
      if (before.deletedAt) return { id, deleted: true };
      const row = await tx.expense.update({ where: { id }, data: { deletedAt: new Date(), deletedBy: actor } });
      await this.event(tx, scope.tenantId, 'EXPENSE', id, 'DELETE', actor, rawExpense(before), rawExpense(row));
      return { id, deleted: true };
    });
  }

  async restoreExpense(scope: AccountingScope, actor: string, id: string) {
    return this.prisma.$transaction(async (tx) => {
      const before = await this.ownExpense(tx, scope, id);
      if (!before.deletedAt) return { id, deleted: false };
      const row = await tx.expense.update({ where: { id }, data: { deletedAt: null, deletedBy: null, updatedBy: actor } });
      await this.event(tx, scope.tenantId, 'EXPENSE', id, 'RESTORE', actor, rawExpense(before), rawExpense(row));
      return { id, deleted: false };
    });
  }

  /** Who did what to one expense, template or category, oldest first. */
  async history(scope: AccountingScope, entityId: string) {
    const rows = await this.prisma.accountingEvent.findMany({
      where: { tenantId: scope.tenantId, entityId },
      orderBy: { at: 'asc' },
      take: 200,
    });
    // Branch staff read only their branch's trail.
    if (!scope.isCompany && rows.some((r) => !canTouch(scope, branchInEvent(r.after ?? r.before)))) {
      throw new NotFoundException('Nothing to show');
    }
    const people = await this.names(rows.map((r) => r.actorId));
    return rows.map((r) => ({
      id: r.id,
      at: r.at,
      entityType: r.entityType,
      action: r.action,
      actorId: r.actorId,
      actorName: r.actorId ? people.get(r.actorId) ?? null : null,
      before: r.before,
      after: r.after,
    }));
  }

  // ------------------------------------------------------------ templates

  async templates(scope: AccountingScope, withArchived = false, now = new Date()) {
    await this.generate(scope, now);
    const rows = await this.prisma.expenseTemplate.findMany({
      where: {
        tenantId: scope.tenantId,
        ...(withArchived ? {} : { archivedAt: null }),
        ...(scope.isCompany ? (scope.branchId ? { branchId: scope.branchId } : {}) : { branchId: scope.branchId }),
      },
      orderBy: [{ archivedAt: { sort: 'desc', nulls: 'first' } }, { createdAt: 'asc' }],
      include: { category: true, branch: { select: { id: true, name: true } } },
    });
    return rows.map(templateOut);
  }

  async createTemplate(scope: AccountingScope, actor: string, dto: TemplateDto, now = new Date()) {
    const branchId = branchForWrite(scope, dto.branchId);
    const start = `${dto.startMonth}-01`;
    const end = dto.endMonth ? `${dto.endMonth}-01` : null;
    if (end && end < start) throw new BadRequestException('The last month is before the first');
    const made = await this.prisma.$transaction(async (tx) => {
      if (dto.id) {
        const done = await tx.expenseTemplate.findUnique({ where: { id: dto.id }, include: { category: true, branch: { select: { id: true, name: true } } } });
        if (done) {
          if (done.tenantId !== scope.tenantId) throw new BadRequestException('That id is taken');
          return done;
        }
      }
      await this.liveCategory(tx, scope.tenantId, dto.categoryId);
      const row = await tx.expenseTemplate.create({
        data: {
          ...(dto.id ? { id: dto.id } : {}),
          tenantId: scope.tenantId,
          branchId,
          categoryId: dto.categoryId,
          amount: new Prisma.Decimal(dto.amount),
          dayOfMonth: dto.dayOfMonth,
          startMonth: dateOf(start),
          endMonth: end ? dateOf(end) : null,
          comment: dto.comment ?? null,
          createdBy: actor,
        },
        include: { category: true, branch: { select: { id: true, name: true } } },
      });
      await this.event(tx, scope.tenantId, 'TEMPLATE', row.id, 'CREATE', actor, null, rawTemplate(row));
      return row;
    });
    // The months already due appear at once, not on the next read.
    await this.generate(scope, now);
    return templateOut(made);
  }

  /**
   * A change applies to the months not generated yet; rows already made keep
   * what they were made with (edit those one by one). Moving the first month
   * earlier or the last one later fills the months in between.
   */
  async updateTemplate(scope: AccountingScope, actor: string, id: string, dto: UpdateTemplateDto, now = new Date()) {
    const row = await this.prisma.$transaction(async (tx) => {
      const before = await tx.expenseTemplate.findFirst({ where: { id, tenantId: scope.tenantId } });
      if (!before || !canTouch(scope, before.branchId)) throw new NotFoundException('No such recurring expense');
      if (before.archivedAt) throw new BadRequestException('The recurring expense is stopped');
      const data: Prisma.ExpenseTemplateUncheckedUpdateInput = { updatedBy: actor };
      if (dto.branchId !== undefined) data.branchId = branchForWrite(scope, dto.branchId);
      if (dto.categoryId !== undefined) {
        await this.liveCategory(tx, scope.tenantId, dto.categoryId, before.categoryId);
        data.categoryId = dto.categoryId;
      }
      if (dto.amount !== undefined) data.amount = new Prisma.Decimal(dto.amount);
      if (dto.dayOfMonth !== undefined) data.dayOfMonth = dto.dayOfMonth;
      if (dto.comment !== undefined) data.comment = dto.comment;
      const start = dto.startMonth ? `${dto.startMonth}-01` : ymdOf(before.startMonth);
      const end = dto.endMonth === undefined ? (before.endMonth ? ymdOf(before.endMonth) : null) : dto.endMonth ? `${dto.endMonth}-01` : null;
      if (end && end < start) throw new BadRequestException('The last month is before the first');
      if (dto.startMonth !== undefined || dto.endMonth !== undefined) {
        data.startMonth = dateOf(start);
        data.endMonth = end ? dateOf(end) : null;
        // Looked at again from the start; the unique key keeps what exists.
        data.generatedThrough = null;
      }
      const after = await tx.expenseTemplate.update({ where: { id }, data, include: { category: true, branch: { select: { id: true, name: true } } } });
      await this.event(tx, scope.tenantId, 'TEMPLATE', id, 'UPDATE', actor, rawTemplate(before), rawTemplate(after));
      return after;
    });
    await this.generate(scope, now);
    return templateOut(row);
  }

  /** Stop a recurring expense. The months it already made stay; no new ones come. */
  async stopTemplate(scope: AccountingScope, actor: string, id: string, now = new Date()) {
    // What was owed up to today is made before the template stops.
    await this.generate(scope, now);
    return this.prisma.$transaction(async (tx) => {
      const before = await tx.expenseTemplate.findFirst({ where: { id, tenantId: scope.tenantId } });
      if (!before || !canTouch(scope, before.branchId)) throw new NotFoundException('No such recurring expense');
      if (before.archivedAt) return { id, stopped: true };
      const after = await tx.expenseTemplate.update({ where: { id }, data: { archivedAt: new Date(), updatedBy: actor } });
      await this.event(tx, scope.tenantId, 'TEMPLATE', id, 'ARCHIVE', actor, rawTemplate(before), rawTemplate(after));
      return { id, stopped: true };
    });
  }
}

// ------------------------------------------------------------ shapes

/**
 * The one-field name the box's till reads (`expense_categories.name`): the
 * first of Russian, Turkmen, English that is filled.
 */
export const baseName = (n: { nameRu?: string | null; nameTm?: string | null; nameEn?: string | null }) =>
  (n.nameRu || n.nameTm || n.nameEn || '').trim().slice(0, 80) || null;

type CategoryRow = { id: string; code: string | null; name: string; nameRu: string | null; nameTm: string | null; nameEn: string | null; accrual: boolean; sortOrder: number; archivedAt: Date | null };

export const categoryOut = (c: CategoryRow) => ({
  id: c.id,
  code: c.code,
  name: c.name,
  nameRu: c.nameRu,
  nameTm: c.nameTm,
  nameEn: c.nameEn,
  accrual: c.accrual,
  sortOrder: c.sortOrder,
  archived: !!c.archivedAt,
});

type ExpenseRow = Prisma.ExpenseGetPayload<{ include: { category: true; branch: { select: { id: true; name: true } } } }> & { salaryEntry?: { id: string } | null };
type ExpensePlain = Prisma.ExpenseGetPayload<object>;

function rawExpense(e: ExpensePlain) {
  return {
    branchId: e.branchId,
    categoryId: e.categoryId,
    amount: money(e.amount),
    paidOn: ymdOf(e.paidOn),
    periodMonth: ymdOf(e.periodMonth).slice(0, 7),
    comment: e.comment,
    cashDeskId: e.cashDeskId ?? null,
    templateId: e.templateId,
    deletedAt: e.deletedAt,
  };
}

function expenseOut(e: ExpenseRow, people: Map<string, string>) {
  const who = (id: string | null) => (id ? people.get(id) ?? null : null);
  return {
    id: e.id,
    branchId: e.branchId,
    branchName: e.branch?.name ?? null,
    category: categoryOut(e.category),
    amount: money(e.amount),
    paidOn: ymdOf(e.paidOn),
    periodMonth: ymdOf(e.periodMonth).slice(0, 7),
    comment: e.comment,
    templateId: e.templateId,
    /** Made by a salary payout: changed and deleted only in «Зарплата». */
    salaryEntryId: e.salaryEntry?.id ?? null,
    createdBy: e.createdBy,
    createdByName: who(e.createdBy),
    createdAt: e.createdAt,
    updatedBy: e.updatedBy,
    updatedByName: who(e.updatedBy),
    updatedAt: e.updatedAt,
    deletedAt: e.deletedAt,
    deletedBy: e.deletedBy,
    deletedByName: who(e.deletedBy),
  };
}

type TemplateRow = Prisma.ExpenseTemplateGetPayload<{ include: { category: true; branch: { select: { id: true; name: true } } } }>;
type TemplatePlain = Prisma.ExpenseTemplateGetPayload<object>;

function rawTemplate(t: TemplatePlain) {
  return {
    branchId: t.branchId,
    categoryId: t.categoryId,
    amount: money(t.amount),
    dayOfMonth: t.dayOfMonth,
    startMonth: ymdOf(t.startMonth).slice(0, 7),
    endMonth: t.endMonth ? ymdOf(t.endMonth).slice(0, 7) : null,
    comment: t.comment,
    archivedAt: t.archivedAt,
  };
}

function templateOut(t: TemplateRow) {
  return {
    id: t.id,
    branchId: t.branchId,
    branchName: t.branch?.name ?? null,
    category: categoryOut(t.category),
    amount: money(t.amount),
    dayOfMonth: t.dayOfMonth,
    startMonth: ymdOf(t.startMonth).slice(0, 7),
    endMonth: t.endMonth ? ymdOf(t.endMonth).slice(0, 7) : null,
    comment: t.comment,
    stopped: !!t.archivedAt,
    createdAt: t.createdAt,
  };
}

function branchInEvent(v: unknown): string | null {
  return v && typeof v === 'object' && 'branchId' in v ? ((v as { branchId: string | null }).branchId ?? null) : null;
}

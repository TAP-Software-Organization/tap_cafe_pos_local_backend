import { BadRequestException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service';

import { startOfDayIn } from '../reports/zoned-day';
import { tillPayments } from '../reports/sales-reports.service';
import { unexplainedByDay, unexplainedOfShifts } from '../reports/shift-cash.service';
import { ARRIVED_SQL } from '../stock/priced-arrivals';

/** The box serves one branch: the cloud's many-branch CTE is its one-branch twin. */
const tillPaymentsIn = (ids: string[], start: Date, end: Date) => tillPayments(ids[0], start, end);
import type { AccountingScope } from './accounting-scope';
import {
  addDays,
  allocateToDays,
  daysBetween,
  fromCents,
  isRealDate,
  isRealMonth,
  lastDayOf,
  monthOf,
  monthsBetween,
  toCents,
  todayIn,
} from './months';

export type GroupBy = 'day' | 'month';

const MAX_DAYS = 366;
const MAX_MONTHS = 24;

/** One line of the profit, in tetri while it is being added up. */
type Cents = {
  paid: number;
  refunds: number;
  debtsRepaid: number;
  cogs: number;
  waste: number;
  stocktake: number;
  expenses: number;
  /** Till salary advances (net of reversals); also inside `expenses`. */
  advances: number;
  /** Till expenses (cash_movements EXPENSE, net of reversals); also inside `expenses`. */
  till: number;
  byCategory: Map<string, number>;
  /** The till's share of each category (already inside `byCategory`). */
  tillByCategory: Map<string, number>;
  /**
   * «Недостача / излишек по кассе»: the unexplained difference of the shifts
   * that opened that day (shift-cash.service.ts) — minus a shortage, plus a
   * surplus. Rasul's rule: what nobody explained is real money.
   */
  cashDiff: number;
};

const zero = (): Cents => ({ paid: 0, refunds: 0, debtsRepaid: 0, cogs: 0, waste: 0, stocktake: 0, expenses: 0, advances: 0, till: 0, byCategory: new Map(), tillByCategory: new Map(), cashDiff: 0 });

/** A till money row of one type, by the cafe's day; a reversal on the day of the row it cancels. */
const tillRows = (type: string, ids: string[], tz: string, start: Date, end: Date, cut = 0) => {
  const at = Prisma.sql`COALESCE(o.created_at, m.created_at)`;
  return Prisma.sql`
    SELECT to_char(((${at} AT TIME ZONE ${tz}) - make_interval(mins => ${cut}::int))::date, 'YYYY-MM-DD') AS d,
           COALESCE(o.category_id, m.category_id)::text AS "categoryId",
           SUM(m.amount)::text AS amount
    FROM cash_movements m
    LEFT JOIN cash_movements o ON o.id = m.reversal_of
    WHERE m.branch_id = ANY(${ids}::uuid[]) AND m.type = ${type}
      -- A reversal comes after its row (a day of slack for a box clock).
      AND m.created_at >= ${new Date(start.getTime() - 86_400_000)}
      AND ${at} >= ${start} AND ${at} < ${end}
    GROUP BY 1, 2`;
};

/**
 * «Бухгалтерия → Прибыль»: by day or by month, for one branch or the whole
 * company. Every line is its own figure, the total last:
 *
 *   Деньги пришли   = оплаты кассы без доставки − возвраты + погашенные долги
 *                     (the dashboard's «Сводка», by when the money came);
 *   − Себестоимость = what the sold dishes took off the shelves (SALE less
 *                     SALE_RETURN), at each product's average purchase cost;
 *   = Валовая прибыль
 *   − Списания      = WASTE at average cost;
 *   − Инвентаризация= COUNT_ADJ: a shortage costs, a surplus gives back;
 *   − Расходы       = by category, by the month they belong to; the
 *                     «Зарплата» line holds the payouts (expenses made by
 *                     «Зарплата») and the advances paid at the till
 *                     (cash_movements SALARY_ADVANCE less reversals, on the
 *                     day of the advance) — an advance is never an expense
 *                     row, so it is counted here once (phase 3, 8 Dec 2026);
 *                     till expenses (cash_movements EXPENSE less reversals)
 *                     go under their category, or «Прочее» when the row
 *                     names none the company has. CASH_IN / CASH_OUT move
 *                     money between the till and the safe — not costs;
 *   ± Недостача / излишек по кассе = the unexplained difference of the
 *                     shifts that opened that day (сверка смены, 9 Dec 2026):
 *                     what nobody explained is fixed as real money, so the
 *                     profit is the till's, not the system's;
 *   = Прибыль.
 *
 * Days are the branch's working days: with «день закрывается в 05:00» a day
 * runs 05:00 → 05:00 (scope.dayStart; across a company only when every
 * branch has the same).
 *
 * Read-only SQL, one query per kind of figure for all branches at once —
 * never a query per branch or per day.
 */
@Injectable()
export class ProfitService {
  constructor(private readonly prisma: PrismaService) {}

  /** The dates the profit covers: whole months for `month`, days for `day`. Pure. */
  static range(groupBy: GroupBy, tz: string, from?: string, to?: string, now = new Date()): { from: string; to: string } {
    const okDay = (v?: string) => !v || isRealDate(v) || (groupBy === 'month' && isRealMonth(v));
    if (!okDay(from) || !okDay(to)) throw new BadRequestException(groupBy === 'month' ? 'Months are YYYY-MM' : 'Dates are YYYY-MM-DD');
    const today = todayIn(tz, now);
    if (groupBy === 'month') {
      const toM = monthOf(to ?? today);
      const fromM = monthOf(from ?? `${toM.slice(0, 4)}-01`);
      if (fromM > toM) throw new BadRequestException('The period starts after it ends');
      if (monthsBetween(fromM, toM).length > MAX_MONTHS) throw new BadRequestException(`At most ${MAX_MONTHS} months`);
      return { from: fromM, to: lastDayOf(toM) };
    }
    const toD = to ?? today;
    const fromD = from ?? monthOf(toD);
    if (fromD > toD) throw new BadRequestException('The period starts after it ends');
    if (daysBetween(fromD, toD).length > MAX_DAYS) throw new BadRequestException(`At most ${MAX_DAYS} days`);
    return { from: fromD, to: toD };
  }

  async profit(scope: AccountingScope, groupBy: GroupBy, fromQ?: string, toQ?: string, now = new Date()) {
    const { from, to } = ProfitService.range(groupBy, scope.tz, fromQ, toQ, now);
    const tz = scope.tz;
    const cut = scope.dayStart ?? 0;
    const start = new Date(startOfDayIn(tz, new Date(`${from}T12:00:00Z`), 0).getTime() + cut * 60_000);
    const end = new Date(startOfDayIn(tz, new Date(`${addDays(to, 1)}T12:00:00Z`), 0).getTime() + cut * 60_000);
    const ids = scope.branchIds;
    const fromMonth = monthOf(from);
    const toMonth = monthOf(to);
    const local = (col: Prisma.Sql) =>
      Prisma.sql`to_char(((${col} AT TIME ZONE ${tz}) - make_interval(mins => ${cut}::int))::date, 'YYYY-MM-DD')`;

    // The expenses in view: a branch's own, or — across the company — every
    // branch's and the company-wide ones.
    const expenseBranch = scope.branchId
      ? Prisma.sql`e.branch_id = ${scope.branchId}::uuid`
      : Prisma.sql`(e.branch_id = ANY(${ids}::uuid[]) OR e.branch_id IS NULL)`;

    const none = ids.length === 0;
    const [money, debts, stock, unpriced, expenses, companyWide, categories, advances, tillExpenses, cashDiffs] = await Promise.all([
      none
        ? []
        : this.prisma.$queryRaw<{ d: string; paid: number; refunds: number }[]>`
            WITH ${tillPaymentsIn(ids, start, end)}
            SELECT ${local(Prisma.sql`COALESCE(pn.captured_at, pn.created_at)`)} AS d,
                   COALESCE(SUM(pn.net) FILTER (WHERE pn.refund_of IS NULL), 0)::float AS paid,
                   COALESCE(SUM(ABS(pn.amount)) FILTER (WHERE pn.refund_of IS NOT NULL), 0)::float AS refunds
            FROM pn GROUP BY 1`,
      none
        ? []
        : this.prisma.$queryRaw<{ d: string; repaid: number }[]>`
            SELECT ${local(Prisma.sql`dp.created_at`)} AS d, COALESCE(SUM(dp.amount), 0)::float AS repaid
            FROM debt_payments dp
            WHERE dp.branch_id = ANY(${ids}::uuid[]) AND dp.created_at >= ${start} AND dp.created_at < ${end}
            GROUP BY 1`,
      // Average cost is read from the whole ledger (Σvalue ÷ Σqty of what came
      // in), as «Склад» reports do; a row that carries its own value uses it.
      none
        ? []
        : this.prisma.$queryRaw<{ d: string; cogs: number; waste: number; stocktake: number }[]>`
            WITH moved AS (
              SELECT m.* FROM stock_movements m
              WHERE m.branch_id = ANY(${ids}::uuid[]) AND m.occurred_at >= ${start} AND m.occurred_at < ${end}
                AND m.reason IN ('SALE', 'SALE_RETURN', 'WASTE', 'COUNT_ADJ')
                -- The restart of the books is not a loss.
                AND NOT EXISTS (
                  SELECT 1 FROM stock_products p
                  WHERE p.id = m.product_id AND p.cost_from = m.occurred_at AND m.reason = 'COUNT_ADJ'
                )
            ),
            avg AS (
              SELECT a.product_id, SUM(a.value_delta) / NULLIF(SUM(a.qty_delta), 0) AS cost
              FROM stock_movements a
              JOIN stock_products p ON p.id = a.product_id
              WHERE a.branch_id = ANY(${ids}::uuid[]) AND ${ARRIVED_SQL}
                AND (p.cost_from IS NULL OR a.occurred_at > p.cost_from)
                AND a.product_id IN (SELECT DISTINCT product_id FROM moved)
              GROUP BY a.product_id
            ),
            v AS (
              SELECT moved.occurred_at, moved.reason,
                     CASE WHEN moved.value_delta <> 0 THEN -moved.value_delta
                          ELSE -moved.qty_delta * COALESCE(avg.cost, 0) END AS cost
              FROM moved LEFT JOIN avg ON avg.product_id = moved.product_id
            )
            SELECT ${local(Prisma.sql`v.occurred_at`)} AS d,
                   COALESCE(SUM(v.cost) FILTER (WHERE v.reason IN ('SALE', 'SALE_RETURN')), 0)::float AS cogs,
                   COALESCE(SUM(v.cost) FILTER (WHERE v.reason = 'WASTE'), 0)::float AS waste,
                   COALESCE(SUM(v.cost) FILTER (WHERE v.reason = 'COUNT_ADJ'), 0)::float AS stocktake
            FROM v GROUP BY 1`,
      // Products sold in the period with no purchase price at all: their
      // share of the cost is missing, and the screen says so.
      none
        ? [{ n: 0 }]
        : this.prisma.$queryRaw<{ n: number }[]>`
            SELECT COUNT(DISTINCT m.product_id)::int AS n
            FROM stock_movements m
            WHERE m.branch_id = ANY(${ids}::uuid[]) AND m.occurred_at >= ${start} AND m.occurred_at < ${end}
              AND m.reason = 'SALE' AND m.value_delta = 0
              AND NOT EXISTS (
                SELECT 1 FROM stock_movements a JOIN stock_products p ON p.id = a.product_id
                WHERE a.branch_id = m.branch_id AND a.product_id = m.product_id AND ${ARRIVED_SQL}
                  AND (p.cost_from IS NULL OR a.occurred_at > p.cost_from)
                -- Summed, so an arrival and its cancellation say nothing.
                HAVING SUM(a.value_delta) > 0
              )`,
      this.prisma.$queryRaw<{ categoryId: string; month: string; paidOn: string; accrual: boolean; amount: string }[]>`
        SELECT e.category_id::text AS "categoryId", to_char(e.period_month, 'YYYY-MM-DD') AS month,
               to_char(e.paid_on, 'YYYY-MM-DD') AS "paidOn", c.accrual, SUM(e.amount)::text AS amount
        FROM expenses e JOIN expense_categories c ON c.id = e.category_id
        WHERE e.tenant_id = ${scope.tenantId}::uuid AND e.deleted_at IS NULL
          AND e.period_month >= ${fromMonth}::date AND e.period_month <= ${toMonth}::date
          AND ${expenseBranch}
        GROUP BY 1, 2, 3, 4`,
      // One branch in view: what the company spent with no branch in the same
      // months. Not in this branch's profit; shown beside it.
      scope.branchId && scope.isCompany
        ? this.prisma.$queryRaw<{ amount: string | null }[]>`
            SELECT SUM(e.amount)::text AS amount FROM expenses e
            WHERE e.tenant_id = ${scope.tenantId}::uuid AND e.deleted_at IS NULL AND e.branch_id IS NULL
              AND e.period_month >= ${fromMonth}::date AND e.period_month <= ${toMonth}::date`
        : Promise.resolve(null),
      this.prisma.expenseCategory.findMany({
        where: { tenantId: scope.tenantId },
        select: { id: true, code: true, name: true, nameRu: true, nameTm: true, nameEn: true, accrual: true, archivedAt: true, sortOrder: true },
        orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
      }),
      // Salary advances paid at the till, by the day of the advance; a
      // reversal cancels its advance on the advance's day (as «Зарплата»
      // counts it in the advance's month).
      none ? [] : this.prisma.$queryRaw<{ d: string; categoryId: string | null; amount: string }[]>(tillRows('SALARY_ADVANCE', ids, tz, start, end, cut)),
      // Expenses paid from the till, the same way, by their category.
      none ? [] : this.prisma.$queryRaw<{ d: string; categoryId: string | null; amount: string }[]>(tillRows('EXPENSE', ids, tz, start, end, cut)),
      // What the till really held against what the system says, unexplained.
      unexplainedByDay(this.prisma, ids, start, end, tz, cut),
    ]);

    // Buckets: every day (or month) of the range, empty ones included.
    const keys = groupBy === 'day' ? daysBetween(from, to) : monthsBetween(from, to);
    const bucket = new Map(keys.map((k) => [k, zero()]));
    const at = (day: string) => bucket.get(groupBy === 'day' ? day : monthOf(day));

    for (const r of money) {
      const b = at(r.d);
      if (b) {
        b.paid += toCents(r.paid);
        b.refunds += toCents(r.refunds);
      }
    }
    for (const r of debts) {
      const b = at(r.d);
      if (b) b.debtsRepaid += toCents(r.repaid);
    }
    for (const r of stock) {
      const b = at(r.d);
      if (b) {
        b.cogs += toCents(r.cogs);
        b.waste += toCents(r.waste);
        b.stocktake += toCents(r.stocktake);
      }
    }
    for (const r of expenses) {
      const cents = toCents(r.amount);
      const add = (b: Cents | undefined, c: number) => {
        if (!b || !c) return;
        b.expenses += c;
        b.byCategory.set(r.categoryId, (b.byCategory.get(r.categoryId) ?? 0) + c);
      };
      if (groupBy === 'month') add(bucket.get(r.month), cents);
      else for (const [day, c] of allocateToDays({ amountCents: cents, periodMonth: r.month, paidOn: r.paidOn, accrual: r.accrual })) add(bucket.get(day), c);
    }

    const payroll = categories.find((c) => c.code === 'PAYROLL')?.id ?? null;
    for (const r of advances) {
      const b = at(r.d);
      const c = toCents(r.amount);
      if (!b || !c) continue;
      b.advances += c;
      b.expenses += c;
      if (payroll) b.byCategory.set(payroll, (b.byCategory.get(payroll) ?? 0) + c);
    }
    const known = new Set(categories.map((c) => c.id));
    const other = categories.find((c) => c.code === 'OTHER')?.id ?? null;
    for (const r of tillExpenses) {
      const b = at(r.d);
      const c = toCents(r.amount);
      if (!b || !c) continue;
      b.till += c;
      b.expenses += c;
      const cat = r.categoryId && known.has(r.categoryId) ? r.categoryId : other;
      if (cat) {
        b.byCategory.set(cat, (b.byCategory.get(cat) ?? 0) + c);
        b.tillByCategory.set(cat, (b.tillByCategory.get(cat) ?? 0) + c);
      }
    }

    for (const r of cashDiffs) {
      const b = at(r.d);
      if (b) b.cashDiff += toCents(r.amount);
    }

    const total = zero();
    const rows = keys.map((key) => {
      const b = bucket.get(key)!;
      for (const k of ['paid', 'refunds', 'debtsRepaid', 'cogs', 'waste', 'stocktake', 'expenses', 'advances', 'till', 'cashDiff'] as const) total[k] += b[k];
      for (const [c, v] of b.byCategory) total.byCategory.set(c, (total.byCategory.get(c) ?? 0) + v);
      for (const [c, v] of b.tillByCategory) total.tillByCategory.set(c, (total.tillByCategory.get(c) ?? 0) + v);
      return { key, ...out(b) };
    });

    const used = new Set(total.byCategory.keys());
    return {
      currency: 'TMT',
      groupBy,
      from,
      to,
      timezone: tz,
      /** When the working day ends («05:00»), null — midnight. */
      dayStart: cut ? `${String(Math.floor(cut / 60)).padStart(2, '0')}:${String(cut % 60).padStart(2, '0')}` : null,
      branchId: scope.branchId,
      branches: scope.branches.filter((b) => scope.branchIds.includes(b.id)).map((b) => ({ id: b.id, name: b.name })),
      // Every category with money in the period, active ones first, then archived.
      categories: categories
        .filter((c) => used.has(c.id))
        .map((c) => ({ id: c.id, code: c.code, name: c.name, nameRu: c.nameRu, nameTm: c.nameTm, nameEn: c.nameEn, accrual: c.accrual, archived: !!c.archivedAt })),
      rows,
      totals: out(total),
      companyWideExpenses: companyWide ? fromCents(toCents(companyWide[0]?.amount ?? 0)) : null,
      unpricedProducts: unpriced[0]?.n ?? 0,
    };
  }

  /**
   * «Прибыль» по сменам: the shifts named, one row each. Money and refunds as
   * the drawer counts them (a payment in the shift it was taken in, a refund in
   * the shift it left), debts repaid in the shift, the cost of what left the
   * shelves while the shift was open, till expenses and advances of the
   * shift, and its unexplained difference. Monthly expenses («Бухгалтерия →
   * Расходы») belong to months, not shifts, and are left out — the answer
   * says so (`monthlyExpensesExcluded`).
   */
  async profitByShifts(scope: AccountingScope, shiftIdsRaw: string) {
    const shiftIds = [...new Set(String(shiftIdsRaw).split(',').map((x) => x.trim()).filter(Boolean))];
    const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!shiftIds.length || shiftIds.length > 62 || !shiftIds.every((x) => UUID.test(x))) {
      throw new BadRequestException('shiftIds: 1–62 shift uuids, comma-separated');
    }
    const ids = scope.branchIds;
    const shifts = ids.length
      ? await this.prisma.shift.findMany({
          where: { id: { in: shiftIds }, branchId: { in: ids } },
          select: { id: true, branchId: true, openedAt: true, closedAt: true, openedByUser: { select: { username: true, phone: true } } },
          orderBy: { openedAt: 'asc' },
        })
      : [];
    if (!shifts.length) throw new BadRequestException('No such shifts here');
    const list = shifts.map((x) => x.id);
    const [money, debts, stock, moves, cashDiffs, categories] = await Promise.all([
      this.prisma.$queryRaw<{ d: string; paid: number; refunds: number }[]>`
        SELECT s.id::text AS d,
               COALESCE(SUM(op.amount) FILTER (WHERE op.refund_of IS NULL AND op.shift_id = s.id AND op.status = 'CAPTURED'), 0)::float AS paid,
               COALESCE(SUM(op.amount) FILTER (WHERE op.refund_of IS NOT NULL AND op.status = 'REFUNDED'
                 AND COALESCE(op.refunded_at, op.created_at) >= s.opened_at
                 AND COALESCE(op.refunded_at, op.created_at) <= COALESCE(s.closed_at, now())), 0)::float AS refunds
        FROM shifts s
        JOIN order_payments op ON op.branch_id = s.branch_id
          AND (op.shift_id = s.id OR op.refund_of IS NOT NULL)
          AND COALESCE(op.refunded_at, op.captured_at, op.created_at) >= s.opened_at - interval '1 day'
        WHERE s.id = ANY(${list}::uuid[])
        GROUP BY s.id`,
      this.prisma.$queryRaw<{ d: string; repaid: number }[]>`
        SELECT dp.shift_id::text AS d, COALESCE(SUM(dp.amount), 0)::float AS repaid
        FROM debt_payments dp WHERE dp.shift_id = ANY(${list}::uuid[]) GROUP BY 1`,
      this.prisma.$queryRaw<{ d: string; cogs: number; waste: number; stocktake: number }[]>`
        WITH moved AS (
          SELECT s.id AS shift_id, m.* FROM shifts s
          JOIN stock_movements m ON m.branch_id = s.branch_id
            AND m.occurred_at >= s.opened_at AND m.occurred_at <= COALESCE(s.closed_at, now())
            AND m.reason IN ('SALE', 'SALE_RETURN', 'WASTE', 'COUNT_ADJ')
            AND NOT EXISTS (
              SELECT 1 FROM stock_products p
              WHERE p.id = m.product_id AND p.cost_from = m.occurred_at AND m.reason = 'COUNT_ADJ'
            )
          WHERE s.id = ANY(${list}::uuid[])
        ),
        avg AS (
          SELECT a.product_id, SUM(a.value_delta) / NULLIF(SUM(a.qty_delta), 0) AS cost
          FROM stock_movements a
          JOIN stock_products p ON p.id = a.product_id
          WHERE a.branch_id = ANY(${ids}::uuid[]) AND ${ARRIVED_SQL}
            AND (p.cost_from IS NULL OR a.occurred_at > p.cost_from)
            AND a.product_id IN (SELECT DISTINCT product_id FROM moved)
          GROUP BY a.product_id
        ),
        v AS (
          SELECT moved.shift_id, moved.reason,
                 CASE WHEN moved.value_delta <> 0 THEN -moved.value_delta
                      ELSE -moved.qty_delta * COALESCE(avg.cost, 0) END AS cost
          FROM moved LEFT JOIN avg ON avg.product_id = moved.product_id
        )
        SELECT v.shift_id::text AS d,
               COALESCE(SUM(v.cost) FILTER (WHERE v.reason IN ('SALE', 'SALE_RETURN')), 0)::float AS cogs,
               COALESCE(SUM(v.cost) FILTER (WHERE v.reason = 'WASTE'), 0)::float AS waste,
               COALESCE(SUM(v.cost) FILTER (WHERE v.reason = 'COUNT_ADJ'), 0)::float AS stocktake
        FROM v GROUP BY 1`,
      this.prisma.$queryRaw<{ d: string; type: string; categoryId: string | null; amount: string }[]>`
        SELECT m.shift_id::text AS d, m.type, COALESCE(o.category_id, m.category_id)::text AS "categoryId", SUM(m.amount)::text AS amount
        FROM cash_movements m LEFT JOIN cash_movements o ON o.id = m.reversal_of
        WHERE m.shift_id = ANY(${list}::uuid[]) AND m.type IN ('EXPENSE', 'SALARY_ADVANCE')
        GROUP BY 1, 2, 3`,
      unexplainedOfShifts(this.prisma, ids, list),
      this.prisma.expenseCategory.findMany({
        where: { tenantId: scope.tenantId },
        select: { id: true, code: true, name: true, nameRu: true, nameTm: true, nameEn: true, accrual: true, archivedAt: true, sortOrder: true },
        orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
      }),
    ]);

    const bucket = new Map(list.map((k) => [k, zero()]));
    for (const r of money) {
      const b = bucket.get(r.d);
      if (b) {
        b.paid += toCents(r.paid);
        b.refunds += toCents(r.refunds);
      }
    }
    for (const r of debts) {
      const b = bucket.get(r.d);
      if (b) b.debtsRepaid += toCents(r.repaid);
    }
    for (const r of stock) {
      const b = bucket.get(r.d);
      if (b) {
        b.cogs += toCents(r.cogs);
        b.waste += toCents(r.waste);
        b.stocktake += toCents(r.stocktake);
      }
    }
    const payroll = categories.find((c) => c.code === 'PAYROLL')?.id ?? null;
    const other = categories.find((c) => c.code === 'OTHER')?.id ?? null;
    const known = new Set(categories.map((c) => c.id));
    for (const r of moves) {
      const b = bucket.get(r.d);
      const c = toCents(r.amount);
      if (!b || !c) continue;
      b.expenses += c;
      const cat = r.type === 'SALARY_ADVANCE' ? payroll : r.categoryId && known.has(r.categoryId) ? r.categoryId : other;
      if (r.type === 'SALARY_ADVANCE') b.advances += c;
      else b.till += c;
      if (cat) {
        b.byCategory.set(cat, (b.byCategory.get(cat) ?? 0) + c);
        if (r.type !== 'SALARY_ADVANCE') b.tillByCategory.set(cat, (b.tillByCategory.get(cat) ?? 0) + c);
      }
    }
    for (const r of cashDiffs) {
      const b = bucket.get(r.d);
      if (b) b.cashDiff += toCents(r.amount);
    }

    const total = zero();
    const rows = shifts.map((sh) => {
      const b = bucket.get(sh.id)!;
      for (const k of ['paid', 'refunds', 'debtsRepaid', 'cogs', 'waste', 'stocktake', 'expenses', 'advances', 'till', 'cashDiff'] as const) total[k] += b[k];
      for (const [c, v] of b.byCategory) total.byCategory.set(c, (total.byCategory.get(c) ?? 0) + v);
      for (const [c, v] of b.tillByCategory) total.tillByCategory.set(c, (total.tillByCategory.get(c) ?? 0) + v);
      return {
        key: sh.id,
        shift: {
          id: sh.id,
          branchId: sh.branchId,
          openedAt: sh.openedAt.toISOString(),
          closedAt: sh.closedAt ? sh.closedAt.toISOString() : null,
          openedByName: sh.openedByUser?.username ?? sh.openedByUser?.phone ?? null,
        },
        ...out(b),
      };
    });
    const used = new Set(total.byCategory.keys());
    return {
      currency: 'TMT',
      groupBy: 'shift',
      timezone: scope.tz,
      branchId: scope.branchId,
      monthlyExpensesExcluded: true,
      categories: categories
        .filter((c) => used.has(c.id))
        .map((c) => ({ id: c.id, code: c.code, name: c.name, nameRu: c.nameRu, nameTm: c.nameTm, nameEn: c.nameEn, accrual: c.accrual, archived: !!c.archivedAt })),
      rows,
      totals: out(total),
      companyWideExpenses: null,
      unpricedProducts: 0,
    };
  }
}

/** A line set in manats, with the derived totals. */
export function out(b: Cents) {
  const moneyIn = b.paid - b.refunds + b.debtsRepaid;
  const gross = moneyIn - b.cogs;
  const profit = gross - b.waste - b.stocktake - b.expenses + b.cashDiff;
  return {
    paid: fromCents(b.paid),
    refunds: fromCents(b.refunds),
    debtsRepaid: fromCents(b.debtsRepaid),
    moneyIn: fromCents(moneyIn),
    cogs: fromCents(b.cogs),
    grossProfit: fromCents(gross),
    waste: fromCents(b.waste),
    stocktake: fromCents(b.stocktake),
    expenses: fromCents(b.expenses),
    expensesByCategory: Object.fromEntries([...b.byCategory].map(([k, v]) => [k, fromCents(v)])),
    /** Of `expenses` (and of «Зарплата»): salary advances paid at the till. */
    salaryAdvances: fromCents(b.advances),
    /** Of `expenses`: paid from the till (cash_movements EXPENSE less reversals). */
    tillExpenses: fromCents(b.till),
    /** The till's share of each category in `expensesByCategory`. */
    tillExpensesByCategory: Object.fromEntries([...b.tillByCategory].map(([k, v]) => [k, fromCents(v)])),
    /** «Недостача / излишек по кассе»: unexplained, minus a shortage. Inside `profit`. */
    cashDifference: fromCents(b.cashDiff),
    /** The money the till really took: moneyIn + cashDifference. */
    realMoneyIn: fromCents(moneyIn + b.cashDiff),
    profit: fromCents(profit),
  };
}

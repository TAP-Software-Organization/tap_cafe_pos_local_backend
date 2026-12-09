import { createHash } from 'node:crypto';
import { Prisma } from '@prisma/client';

import { dateOf, dayOfMonth, monthOf, monthsToGenerate, todayIn, ymdOf } from './months';

/*
 * The same file lives in the box (tap_cafe_pos_local_backend,
 * src/modules/accounting/recurring.ts). Keep the two in step: both sides make
 * the same rows, and the ids below must come out byte for byte the same.
 */

type Db = Pick<Prisma.TransactionClient, 'expenseTemplate' | 'expense'>;

/** uuid namespace of generated months (a fixed random v4; never change it). */
const GENERATED_NS = '6f1d2c4e-8a3b-4f57-9c1e-2b7d5a90e3c4';

/**
 * The id of the expense a template makes for a month: uuid v3 (RFC 4122, md5)
 * of `template_id:YYYY-MM-01`. The cloud and the box compute the same id, so a
 * month generated on both sides is one row, not two (9 Dec 2026, «Бухгалтерия»
 * on the box). The unique key (template_id, period_month) stays as it was.
 */
export function generatedExpenseId(templateId: string, month: string): string {
  const ns = Buffer.from(GENERATED_NS.replace(/-/g, ''), 'hex');
  const b = createHash('md5').update(Buffer.concat([ns, Buffer.from(`${templateId.toLowerCase()}:${monthOf(month)}`, 'utf8')])).digest();
  b[6] = (b[6] & 0x0f) | 0x30;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

/**
 * A generated month nobody has touched: no edit, no deletion. Sync lets such
 * a row land only where there is no row of that id yet (guard «generated
 * month», sync engines of both sides), so a month the other side generated
 * never writes over an edit or a deletion made here.
 */
export function untouchedGenerated(row: { template_id?: unknown; updated_by?: unknown; deleted_at?: unknown } | null | undefined): boolean {
  return !!row && row.template_id != null && row.updated_by == null && row.deleted_at == null;
}

/**
 * Recurring expenses are generated lazily, on read (decision, 8 Dec 2026),
 * on the cloud and — since 9 Dec 2026 — on the box as well.
 *
 * Every screen of «Бухгалтерия» and the profit first call this: each live
 * template gets its missing months, from its start up to the current month of
 * the cafe's calendar (or its end month), and never a future month — next
 * month's rent is not an expense yet.
 *
 * Why not a cron job: the gateway runs no scheduler today, and a row nobody
 * looks at does not need to exist yet. Reading is the moment it matters.
 *
 * No twins, on one side or across two: a month's row has an id derived from
 * (template, month) — {@link generatedExpenseId} — and is inserted with ON
 * CONFLICT DO NOTHING, behind the unique key (template_id, period_month). A
 * generated month that the owner deleted stays deleted — its row still holds
 * the key, here and, once synced, on the other side.
 *
 * `generated_through` is no longer written (9 Dec 2026): sync sends whole
 * rows, and a bookkeeping write on a template would win last-write-wins over
 * an edit the other side made offline. Two indexed queries per read instead.
 */
export async function generateRecurring(db: Db, tenantId: string, tz: string, now = new Date(), branchIds?: string[]): Promise<number> {
  const current = monthOf(todayIn(tz, now));
  const due = await db.expenseTemplate.findMany({
    where: {
      tenantId,
      archivedAt: null,
      startMonth: { lte: dateOf(current) },
      ...(branchIds ? { branchId: { in: branchIds } } : {}),
    },
  });
  if (!due.length) return 0;

  const have = await db.expense.findMany({
    where: { templateId: { in: due.map((t) => t.id) } },
    select: { templateId: true, periodMonth: true },
  });
  const made = new Set(have.map((e) => `${e.templateId}:${ymdOf(e.periodMonth)}`));

  const rows: Prisma.ExpenseCreateManyInput[] = [];
  for (const t of due) {
    const months = monthsToGenerate({ startMonth: ymdOf(t.startMonth), endMonth: t.endMonth ? ymdOf(t.endMonth) : null, generatedThrough: null }, current);
    for (const m of months) {
      if (made.has(`${t.id}:${m}`)) continue;
      rows.push({
        id: generatedExpenseId(t.id, m),
        tenantId,
        branchId: t.branchId,
        categoryId: t.categoryId,
        amount: t.amount,
        paidOn: dateOf(dayOfMonth(m, t.dayOfMonth)),
        periodMonth: dateOf(m),
        comment: t.comment,
        templateId: t.id,
        createdBy: t.createdBy,
      });
    }
  }
  if (!rows.length) return 0;
  return (await db.expense.createMany({ data: rows, skipDuplicates: true })).count;
}

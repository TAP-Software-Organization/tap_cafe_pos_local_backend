import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';
import { RequestContext } from '../src/common/types/request-context';
import { generatedExpenseId } from '../src/modules/accounting/recurring';
import { addMonths, monthOf, todayIn } from '../src/modules/accounting/months';
import { generatedMonth } from '../src/modules/sync/sync-engine.service';

/// «Бухгалтерия» на боксе (box 1.1.26, Rasul 9 Dec 2026): the cabinet's
/// section on the till, offline. Categories and salary rates come from the
/// cloud (here: written straight into the table, as sync would); expenses,
/// recurring templates and payroll entries are written here.
describe('бухгалтерия на боксе', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let cashier: string;
  let admin: string;
  let adminCtx: RequestContext;
  const cat: Record<string, string> = {};
  const thisMonth = monthOf(todayIn('Asia/Ashgabat')).slice(0, 7);
  const lastMonth = addMonths(`${thisMonth}-01`, -1).slice(0, 7);

  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    cashier = fixture.tokenFor(world.cashierCtx);
    const prisma = fixture.prisma;
    const role = await prisma.role.create({ data: { name: 'ACCOUNTANT', scope: 'BRANCH' } });
    for (const name of ['accounting.view', 'accounting.manage', 'accounting.till_cash']) {
      const p = await prisma.permission.upsert({ where: { name }, create: { name, groupName: 'accounting' }, update: {} });
      await prisma.rolePermission.create({ data: { roleId: role.id, permissionId: p.id } });
    }
    const user = await prisma.user.create({ data: { tenantId: world.tenantId, username: 'Бухгалтер', phone: `+9936${Date.now() % 10000000}` } });
    await prisma.userRole.create({ data: { userId: user.id, roleId: role.id, branchId: world.branchId } });
    adminCtx = { ...world.cashierCtx, userId: user.id, roleId: role.id };
    admin = fixture.tokenFor(adminCtx);
    // The company's categories, as the cloud sends them.
    let i = 0;
    for (const [code, name, accrual] of [['RENT', 'Аренда', true], ['PAYROLL', 'Зарплата', false], ['OTHER', 'Прочее', false]] as const) {
      const c = await prisma.expenseCategory.create({ data: { tenantId: world.tenantId, code, name, nameRu: name, accrual, sortOrder: (++i) * 10 } });
      cat[code] = c.id;
    }
  });

  const server = () => fixture.app.getHttpServer();
  const as = (token: string) => ({ Authorization: `Bearer ${token}` });
  const get = (path: string, token = admin) => request(server()).get(path).set(as(token));
  const post = (path: string, body: object, token = admin) => request(server()).post(path).set(as(token)).send(body);
  const patch = (path: string, body: object, token = admin) => request(server()).patch(path).set(as(token)).send(body);

  it('кассиру без accounting.* — 403; категории и ставки бокс не пишет', async () => {
    await get('/accounting/expenses', cashier).expect(403);
    await get('/accounting/profit', cashier).expect(403);
    await get('/accounting/payroll', cashier).expect(403);
    const list = await get('/accounting/categories').expect(200);
    expect(list.body.map((c: { code: string }) => c.code)).toEqual(['RENT', 'PAYROLL', 'OTHER']);
    await post('/accounting/categories', { nameRu: 'Реклама' }).expect(403);
    await post('/accounting/payroll/rates', { userId: world.waiterId, kind: 'MONTHLY', amount: 3000, effectiveFrom: `${thisMonth}-01` }).expect(403);
  });

  it('расход: один раз на id клиента, правка, удаление и возврат; «вся компания» — нет', async () => {
    const id = randomUUID();
    const dto = { id, categoryId: cat.OTHER, amount: 120.5, paidOn: `${thisMonth}-01`, comment: 'моющее' };
    const a = await post('/accounting/expenses', dto).expect(201);
    const b = await post('/accounting/expenses', dto).expect(201);
    expect(a.body.id).toBe(id);
    expect(b.body.id).toBe(id);
    expect(a.body).toMatchObject({ branchId: world.branchId, amount: 120.5, periodMonth: thisMonth, category: { code: 'OTHER' } });
    expect(await fixture.prisma.expense.count({ where: { id } })).toBe(1);

    await post('/accounting/expenses', { ...dto, id: undefined, branchId: null }).expect(403);
    await post('/accounting/expenses', { ...dto, id: undefined, amount: 0 }).expect(400);

    const edited = await patch(`/accounting/expenses/${id}`, { amount: 130 }).expect(200);
    expect(edited.body).toMatchObject({ amount: 130, updatedBy: adminCtx.userId });
    await request(server()).delete(`/accounting/expenses/${id}`).set(as(admin)).expect(200);
    const live = await get(`/accounting/expenses?from=${thisMonth}`).expect(200);
    expect(live.body.expenses.map((e: { id: string }) => e.id)).not.toContain(id);
    const gone = await get(`/accounting/expenses?from=${thisMonth}&deleted=1`).expect(200);
    expect(gone.body.expenses.map((e: { id: string }) => e.id)).toEqual([id]);
    await post(`/accounting/expenses/${id}/restore`, {}).expect(201);
    const back = await get(`/accounting/expenses?from=${thisMonth}`).expect(200);
    expect(back.body.total).toBe(130);
    const trail = await get(`/accounting/history/${id}`).expect(200);
    expect(trail.body.map((e: { action: string }) => e.action)).toEqual(['CREATE', 'UPDATE', 'DELETE', 'RESTORE']);
  });

  it('повторяющийся расход: месяцы с id, как у облака, без двойников; будущий — нет', async () => {
    const t = await post('/accounting/recurring', { categoryId: cat.RENT, amount: 15000, dayOfMonth: 31, startMonth: lastMonth, comment: 'аренда' }).expect(201);
    await Promise.all([get(`/accounting/expenses?from=${lastMonth}`), get(`/accounting/expenses?from=${lastMonth}`), get('/accounting/recurring')]);
    const rows = await fixture.prisma.expense.findMany({ where: { templateId: t.body.id }, orderBy: { periodMonth: 'asc' } });
    expect(rows.map((r) => r.id)).toEqual([generatedExpenseId(t.body.id, lastMonth), generatedExpenseId(t.body.id, thisMonth)]);
    expect(rows.every((r) => r.branchId === world.branchId && Number(r.amount) === 15000 && r.updatedBy === null)).toBe(true);
    // Nothing is written to generated_through any more (R11).
    expect((await fixture.prisma.expenseTemplate.findUniqueOrThrow({ where: { id: t.body.id } })).generatedThrough).toBeNull();

    // A deleted month stays deleted.
    await request(server()).delete(`/accounting/expenses/${rows[0].id}`).set(as(admin)).expect(200);
    await get('/accounting/recurring?stopped=1').expect(200);
    expect(await fixture.prisma.expense.count({ where: { templateId: t.body.id } })).toBe(2);
    expect(await fixture.prisma.expense.count({ where: { templateId: t.body.id, deletedAt: null } })).toBe(1);

    // Stopped: no new months.
    await request(server()).delete(`/accounting/recurring/${t.body.id}`).set(as(admin)).expect(200);
    const list = await get('/accounting/recurring?stopped=1').expect(200);
    expect(list.body[0]).toMatchObject({ id: t.body.id, stopped: true });
  });

  it('синк: нетронутый месяц из облака не затирает правку, правка ложится на нетронутый', async () => {
    const t = await post('/accounting/recurring', { categoryId: cat.RENT, amount: 15000, dayOfMonth: 1, startMonth: thisMonth }).expect(201);
    const id = generatedExpenseId(t.body.id, thisMonth);
    const row = await fixture.prisma.expense.findUniqueOrThrow({ where: { id } });
    const q = (sql: string, ...args: unknown[]) => fixture.prisma.$queryRawUnsafe<any[]>(sql, ...args);
    const entry = (payload: Record<string, unknown>) => ({
      id: 1n,
      tableName: 'expenses',
      rowPk: JSON.stringify({ id }),
      op: 'UPDATE' as const,
      payload: { id, template_id: t.body.id, updated_by: null, deleted_at: null, ...payload },
      rowVersion: 1,
      origin: 'remote',
      occurredAt: new Date(),
    });
    // Ours untouched: the cloud's copy is taken (tie → cloud), an edit lands.
    expect(await generatedMonth(q, entry({}))).toBe('apply');
    expect(await generatedMonth(q, entry({ updated_by: randomUUID(), amount: '16000' }))).toBe('apply');
    // Ours edited here: the cloud's untouched month is skipped.
    await patch(`/accounting/expenses/${row.id}`, { amount: 14000 }).expect(200);
    expect(await generatedMonth(q, entry({}))).toBe('skip');
    expect(await generatedMonth(q, entry({ updated_by: randomUUID() }))).toBeNull();
  });

  it('зарплата: начислено по ставке из облака, премия, аванс из кассы, выплата → расход «Зарплата»; прибыль видит всё', async () => {
    const prisma = fixture.prisma;
    await prisma.salaryRate.create({
      data: { tenantId: world.tenantId, branchId: world.branchId, userId: world.waiterId, kind: 'MONTHLY', amount: 3000, effectiveFrom: new Date(`${lastMonth}-01T00:00:00Z`) },
    });
    // Bonus needs a reason; own pay is not one's own to change.
    await post('/accounting/payroll/entries', { userId: world.waiterId, month: thisMonth, kind: 'BONUS', amount: 200 }).expect(400);
    await post('/accounting/payroll/entries', { userId: world.waiterId, month: thisMonth, kind: 'BONUS', amount: 200, comment: 'план' }).expect(201);
    await post('/accounting/payroll/entries', { userId: adminCtx.userId, month: thisMonth, kind: 'BONUS', amount: 1, comment: 'себе' }).expect(403);
    // An advance at the till (cash_movements), in the open shift.
    await post('/cash-movements', { type: 'SALARY_ADVANCE', amount: 500, comment: 'аванс', staffId: world.waiterId }).expect(201);
    const payoutId = randomUUID();
    const payout = { id: payoutId, userId: world.waiterId, month: thisMonth, kind: 'PAYOUT', amount: 1000, date: `${thisMonth}-01` };
    await post('/accounting/payroll/entries', payout).expect(201);
    await post('/accounting/payroll/entries', payout).expect(201);

    const sheet = await get(`/accounting/payroll?month=${thisMonth}`).expect(200);
    const w = sheet.body.staff.find((s: { userId: string }) => s.userId === world.waiterId);
    expect(w).toMatchObject({ accrued: 3000, bonuses: 200, due: 3200, advances: 500, paid: 1000, left: 1700, rate: { kind: 'MONTHLY', amount: 3000 } });
    const entry = await prisma.salaryEntry.findUniqueOrThrow({ where: { id: payoutId } });
    const expense = await prisma.expense.findUniqueOrThrow({ where: { id: entry.expenseId! } });
    expect(expense).toMatchObject({ categoryId: cat.PAYROLL, branchId: world.branchId });
    // A payout's expense changes only with its payout.
    await patch(`/accounting/expenses/${expense.id}`, { amount: 1 }).expect(400);

    await post('/accounting/expenses', { categoryId: cat.OTHER, amount: 80, paidOn: `${thisMonth}-01` }).expect(201);
    const profit = await get(`/accounting/profit?groupBy=month&from=${thisMonth}&to=${thisMonth}`).expect(200);
    expect(profit.body).toMatchObject({ groupBy: 'month', branchId: world.branchId, companyWideExpenses: null });
    expect(profit.body.totals).toMatchObject({ expenses: 1000 + 500 + 80, salaryAdvances: 500, tillExpenses: 0 });
    expect(profit.body.totals.expensesByCategory).toEqual({ [cat.PAYROLL]: 1500, [cat.OTHER]: 80 });
    // By day adds up to the month.
    const days = await get(`/accounting/profit?from=${thisMonth}-01&to=${todayIn('Asia/Ashgabat')}`).expect(200);
    expect(days.body.totals.expenses).toBe(1580);

    // Deleting the payout takes its expense along.
    await request(server()).delete(`/accounting/payroll/entries/${payoutId}`).set(as(admin)).expect(200);
    expect((await prisma.expense.findUniqueOrThrow({ where: { id: expense.id } })).deletedAt).not.toBeNull();
  });

  it('прибыль по сменам — без месячных расходов', async () => {
    const res = await get(`/accounting/profit?groupBy=shift&shiftIds=${world.shiftId}`).expect(200);
    expect(res.body).toMatchObject({ groupBy: 'shift', monthlyExpensesExcluded: true });
    expect(res.body.rows.map((r: { key: string }) => r.key)).toEqual([world.shiftId]);
  });
});

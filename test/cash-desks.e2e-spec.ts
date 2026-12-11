import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';
import { RequestContext } from '../src/common/types/request-context';

/// Кассы филиала и переводы между ними (Rasul, 11 Dec 2026): «к каждой кассе
/// привязать человека; перевод — один создаёт, другой принимает; расход
/// выбирает, из какой кассы деньги».
describe('кассы и переводы', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let cashier: string;
  let admin: string;
  let manager: string;
  let adminCtx: RequestContext;
  let managerCtx: RequestContext;
  let safe: string;

  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    cashier = fixture.tokenFor(world.cashierCtx);
    const prisma = fixture.prisma;
    const role = await prisma.role.create({ data: { name: 'BRANCH_ADMIN', scope: 'BRANCH' } });
    const grants = await prisma.rolePermission.findMany({ where: { roleId: world.cashierCtx.roleId } });
    await prisma.rolePermission.createMany({ data: grants.map((g) => ({ roleId: role.id, permissionId: g.permissionId })) });
    const tillCash = await prisma.permission.create({ data: { name: 'accounting.till_cash', groupName: 'accounting' } });
    await prisma.rolePermission.create({ data: { roleId: role.id, permissionId: tillCash.id } });
    const mk = async (name: string) => {
      const u = await prisma.user.create({ data: { tenantId: world.tenantId, username: name, phone: `+9936${Math.floor(Math.random() * 1e7)}` } });
      await prisma.userRole.create({ data: { userId: u.id, roleId: role.id, branchId: world.branchId } });
      return { ...world.cashierCtx, userId: u.id, roleId: role.id } as RequestContext;
    };
    adminCtx = await mk('Admin');
    managerCtx = await mk('Manager');
    admin = fixture.tokenFor(adminCtx);
    manager = fixture.tokenFor(managerCtx);
    // Кассу заводит облако; здесь — строкой, как её привёз бы синк.
    safe = (
      await prisma.cashDesk.create({
        data: { branchId: world.branchId, name: 'Сейф управляющего', holderUserId: managerCtx.userId },
      })
    ).id;
  });

  const server = () => fixture.app.getHttpServer();
  const as = (t: string) => ({ Authorization: `Bearer ${t}` });
  const post = (path: string, body: object, token = admin) => request(server()).post(path).set(as(token)).send(body);
  const desks = async (token = admin) => (await request(server()).get('/cash-desks').set(as(token)).expect(200)).body;
  const drawer = async () => (await request(server()).get('/shifts/current').set(as(cashier)).expect(200)).body;

  it('кассиру без права денег — 403', async () => {
    await request(server()).get('/cash-desks').set(as(cashier)).expect(403);
    await post('/cash-desks/transfers', { toDeskId: safe, amount: 10 }, cashier).expect(403);
  });

  it('из ящика в сейф: из ящика сразу, в сейф — когда управляющий принял', async () => {
    await post('/cash-movements', { type: 'CASH_IN', amount: 500, comment: 'размен' }).expect(201);
    const before = Number((await drawer()).expectedCash);

    const t = (await post('/cash-desks/transfers', { toDeskId: safe, amount: 300, comment: 'выручка' }).expect(201)).body;
    expect(t).toMatchObject({ status: 'PENDING', fromDeskId: null, toDeskId: safe, fromShiftId: world.shiftId, amount: '300.00' });

    expect(Number((await drawer()).expectedCash)).toBe(before - 300);
    let list = await desks();
    expect(list.desks[0]).toMatchObject({ id: safe, balance: '0.00', pendingIn: '300.00', pendingInCount: 1, holderName: 'Manager' });

    // Принимает только ответственный.
    await post(`/cash-desks/transfers/${t.id}/accept`, {}, admin).expect(403);
    const done = (await post(`/cash-desks/transfers/${t.id}/accept`, {}, manager).expect(201)).body;
    expect(done).toMatchObject({ status: 'ACCEPTED', decidedBy: managerCtx.userId });
    // Повтор того же решения — тот же ответ; другое решение — 409.
    await post(`/cash-desks/transfers/${t.id}/accept`, {}, manager).expect(201);
    await post(`/cash-desks/transfers/${t.id}/reject`, {}, manager).expect(409);

    list = await desks();
    expect(list.desks[0]).toMatchObject({ balance: '300.00', pendingIn: '0.00' });
    expect(Number(list.drawer.balance)).toBe(before - 300);
  });

  it('отказ возвращает деньги в ящик; отменить может автор', async () => {
    const before = Number((await drawer()).expectedCash);
    const a = (await post('/cash-desks/transfers', { toDeskId: safe, amount: 50 }).expect(201)).body;
    await post(`/cash-desks/transfers/${a.id}/reject`, {}, manager).expect(201);
    expect(Number((await drawer()).expectedCash)).toBe(before);

    const b = (await post('/cash-desks/transfers', { toDeskId: safe, amount: 70 }).expect(201)).body;
    await post(`/cash-desks/transfers/${b.id}/cancel`, {}, manager).expect(403);
    await post(`/cash-desks/transfers/${b.id}/cancel`, {}, admin).expect(201);
    expect(Number((await drawer()).expectedCash)).toBe(before);
    expect((await desks()).desks[0]).toMatchObject({ balance: '0.00', pendingIn: '0.00' });
  });

  it('расход из кассы — без смены, со своей кассой; больше, чем в кассе, не отдать', async () => {
    const t = (await post('/cash-desks/transfers', { toDeskId: safe, amount: 200 }).expect(201)).body;
    await post(`/cash-desks/transfers/${t.id}/accept`, {}, manager).expect(201);
    const drawerBefore = Number((await drawer()).expectedCash);

    const m = (await post('/cash-movements', { type: 'EXPENSE', amount: 80, comment: 'мясо', cashDeskId: safe }, manager).expect(201)).body;
    expect(m).toMatchObject({ shiftId: null, cashDeskId: safe });
    expect(Number((await drawer()).expectedCash)).toBe(drawerBefore);
    expect((await desks()).desks[0].balance).toBe('120.00');

    // Сторно ложится в ту же кассу.
    const r = (await post(`/cash-movements/${m.id}/reverse`, { comment: 'ошибка' }, manager).expect(201)).body;
    expect(r).toMatchObject({ shiftId: null, cashDeskId: safe });
    expect((await desks()).desks[0].balance).toBe('200.00');

    // Из сейфа в ящик: отдаёт управляющий, больше остатка — 409.
    await post('/cash-desks/transfers', { fromDeskId: safe, amount: 1000 }, manager).expect(409);
    await post('/cash-desks/transfers', { fromDeskId: safe, amount: 50 }, admin).expect(403);
    const back = (await post('/cash-desks/transfers', { fromDeskId: safe, amount: 50 }, manager).expect(201)).body;
    expect((await desks()).desks[0].balance).toBe('150.00');
    await post(`/cash-desks/transfers/${back.id}/accept`, {}, admin).expect(201);
    expect(Number((await drawer()).expectedCash)).toBe(drawerBefore + 50);

    const all = (await request(server()).get('/cash-desks/transfers').set(as(manager)).expect(200)).body;
    expect(all).toHaveLength(2);
    expect(all[0]).toMatchObject({ fromName: 'Сейф управляющего', toName: null, status: 'ACCEPTED' });
  });

  it('чужая касса и ящик в ящик — 400; повтор по id — та же строка', async () => {
    await post('/cash-desks/transfers', { amount: 10 }).expect(400);
    await post('/cash-desks/transfers', { toDeskId: randomUUID(), amount: 10 }).expect(400);
    await post('/cash-movements', { type: 'EXPENSE', amount: 5, comment: 'x', cashDeskId: randomUUID() }).expect(400);
    const id = randomUUID();
    await post('/cash-desks/transfers', { id, toDeskId: safe, amount: 10 }).expect(201);
    await post('/cash-desks/transfers', { id, toDeskId: safe, amount: 10 }).expect(201);
    expect(await fixture.prisma.cashTransfer.count()).toBe(1);
  });
});

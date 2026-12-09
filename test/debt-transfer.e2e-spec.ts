import { randomUUID } from 'crypto';
import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';
import { RemoteCommandExecutor } from '../src/modules/remote-commands/remote-command.executor';

/// Перенести долг и отвязать долг (Расул, 9 дек 2026: «добавь возможность
/// переносить долг из одного человека в другого или вообще отмена привязки
/// долга»). Бокс 1.1.27.
///
/// Перенос — на гостя или сотрудника, в любую сторону; частично оплаченный
/// долг переходит остатком, оплаты остаются на долге. Отвязанный долг —
/// долг заказа без должника (debtor_id = null): его можно оплатить или
/// привязать заново. Каждое действие — строка журнала с причиной.
describe('перенос и отвязка долга (бокс 1.1.27)', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let cashier: string;
  let exec: RemoteCommandExecutor;

  beforeAll(async () => {
    await fixture.start();
    exec = fixture.app.get(RemoteCommandExecutor);
  });
  afterAll(() => fixture.stop());

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    cashier = fixture.tokenFor(world.cashierCtx);
  });

  const server = () => fixture.app.getHttpServer();
  const as = () => ({ Authorization: `Bearer ${cashier}` });
  const db = () => fixture.prisma;

  async function grant(name: string) {
    const permission = await db().permission.upsert({
      where: { name },
      update: {},
      create: { name, groupName: name.split('.')[0] },
    });
    await db().rolePermission.create({
      data: { roleId: world.cashierCtx.roleId, permissionId: permission.id },
    });
  }

  /// Two lattes (20) on the waiter's tab.
  async function staffDebt() {
    const order = await request(server())
      .post('/orders')
      .set(as())
      .send({ orderType: 'TAKEAWAY', items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 2 }] })
      .expect(201);
    const res = await request(server())
      .post(`/orders/${order.body.id}/debt`)
      .set(as())
      .send({ debtorKind: 'STAFF', debtorId: world.waiterId })
      .expect(201);
    return { orderId: order.body.id as string, debt: res.body.debt };
  }

  const guest = (fullName: string, phone: string) =>
    db().customer.create({ data: { branchId: world.branchId, fullName, phone } });

  it('без права orders.debt — 403, и долг на прежнем человеке', async () => {
    await grant('orders.debt');
    const { debt } = await staffDebt();
    const perm = await db().permission.findUniqueOrThrow({ where: { name: 'orders.debt' } });
    await db().rolePermission.deleteMany({ where: { permissionId: perm.id } });
    const g = await guest('Мерген', '+99365000011');

    await request(server())
      .post(`/debts/${debt.id}/transfer`)
      .set(as())
      .send({ debtorKind: 'CUSTOMER', debtorId: g.id, reason: 'ошиблись' })
      .expect(403);
    await request(server()).post(`/debts/${debt.id}/unlink`).set(as()).send({ reason: 'ошиблись' }).expect(403);
    expect((await db().debt.findUniqueOrThrow({ where: { id: debt.id } })).debtorId).toBe(world.waiterId);
  });

  it('сотрудник → гость: остаток на госте, оплата остаётся, журнал с причиной', async () => {
    await grant('orders.debt');
    const { orderId, debt } = await staffDebt();
    await request(server()).post(`/debts/${debt.id}/payments`).set(as()).send({ type: 'CASH', amount: 5 }).expect(201);
    const g = await guest('Мерген', '+99365000012');

    // Без причины — отказ.
    await request(server())
      .post(`/debts/${debt.id}/transfer`)
      .set(as())
      .send({ debtorKind: 'CUSTOMER', debtorId: g.id, reason: '  ' })
      .expect(400);

    const moved = await request(server())
      .post(`/debts/${debt.id}/transfer`)
      .set(as())
      .send({ debtorKind: 'CUSTOMER', debtorId: g.id, reason: 'брал для гостя' })
      .expect(201);
    expect(moved.body).toMatchObject({
      linked: true,
      debtorKind: 'CUSTOMER',
      debtorId: g.id,
      debtorName: 'Мерген',
      debtorPhone: '+99365000012',
      amount: '20.00',
      repaidAmount: '5.00',
      remaining: '15.00',
    });
    expect(moved.body.payments).toHaveLength(1);
    expect(moved.body.history).toHaveLength(1);
    expect(moved.body.history[0]).toMatchObject({
      action: 'debt.transferred',
      reason: 'брал для гостя',
      remaining: '15.00',
      from: { kind: 'STAFF', id: world.waiterId, name: 'Waiter' },
      to: { kind: 'CUSTOMER', id: g.id, name: 'Мерген' },
    });

    const ev = await db().orderEvent.findFirstOrThrow({ where: { action: 'debt.transferred' } });
    expect(ev.orderId).toBe(orderId);
    expect(ev.actorUserId).toBe(world.cashierCtx.userId);
    expect(Number(ev.amount)).toBe(15);
    // Старый журнал читает имена из from/to.
    expect(ev.details).toMatchObject({ debtId: debt.id, from: 'Waiter', to: 'Мерген', reason: 'брал для гостя' });

    // Тот же человек ещё раз — отказ.
    await request(server())
      .post(`/debts/${debt.id}/transfer`)
      .set(as())
      .send({ debtorKind: 'CUSTOMER', debtorId: g.id, reason: 'ещё раз' })
      .expect(400);

    // Фильтры: теперь он у гостей, не у сотрудников.
    const staff = await request(server()).get('/debts?debtorKind=STAFF').set(as()).expect(200);
    expect(staff.body.debts).toHaveLength(0);
    const guests = await request(server()).get('/debts?debtorKind=CUSTOMER').set(as()).expect(200);
    expect(guests.body.debts.map((d: { id: string }) => d.id)).toEqual([debt.id]);
    expect(guests.body.totalOwed).toBe('15.00');
  });

  it('гость → гость и гость → сотрудник; новый гость заводится в справочник', async () => {
    await grant('orders.debt');
    const { debt } = await staffDebt();
    const toNew = await request(server())
      .post(`/debts/${debt.id}/transfer`)
      .set(as())
      .send({ debtorKind: 'CUSTOMER', newCustomer: { fullName: 'Довлет', phone: '+99365000013' }, reason: 'его заказ' })
      .expect(201);
    const dovlet = await db().customer.findFirstOrThrow({ where: { phone: '+99365000013' } });
    expect(toNew.body.debtorId).toBe(dovlet.id);

    const other = await guest('Aýna', '+99365000014');
    await request(server())
      .post(`/debts/${debt.id}/transfer`)
      .set(as())
      .send({ debtorKind: 'CUSTOMER', debtorId: other.id, reason: 'платит подруга' })
      .expect(201);
    const back = await request(server())
      .post(`/debts/${debt.id}/transfer`)
      .set(as())
      .send({ debtorKind: 'STAFF', debtorId: world.waiterId, reason: 'вычесть из зарплаты' })
      .expect(201);
    expect(back.body).toMatchObject({ debtorKind: 'STAFF', debtorId: world.waiterId, remaining: '20.00' });
    expect(back.body.history.map((h: { action: string }) => h.action)).toEqual([
      'debt.transferred',
      'debt.transferred',
      'debt.transferred',
    ]);

    // Чужой гость (другого филиала) — не найден.
    const branch2 = await db().branch.create({ data: { tenantId: world.tenantId, name: 'Other', address: 'y' } });
    const stranger = await db().customer.create({ data: { branchId: branch2.id, fullName: 'Stranger' } });
    await request(server())
      .post(`/debts/${debt.id}/transfer`)
      .set(as())
      .send({ debtorKind: 'CUSTOMER', debtorId: stranger.id, reason: 'x' })
      .expect(404);
  });

  it('отвязать: долг заказа без должника, «без привязки», оплачивается и привязывается заново', async () => {
    await grant('orders.debt');
    const { debt } = await staffDebt();
    const free = await request(server())
      .post(`/debts/${debt.id}/unlink`)
      .set(as())
      .send({ reason: 'не его заказ' })
      .expect(201);
    expect(free.body).toMatchObject({ linked: false, debtorId: null, debtorName: '', debtorPhone: null, remaining: '20.00' });
    expect(free.body.history[0]).toMatchObject({
      action: 'debt.unlinked',
      reason: 'не его заказ',
      from: { id: world.waiterId },
      to: null,
    });
    // Второй раз отвязывать нечего.
    await request(server()).post(`/debts/${debt.id}/unlink`).set(as()).send({ reason: 'x' }).expect(400);

    const none = await request(server()).get('/debts?debtorKind=NONE').set(as()).expect(200);
    expect(none.body.debts.map((d: { id: string }) => d.id)).toEqual([debt.id]);
    const staff = await request(server()).get('/debts?debtorKind=STAFF').set(as()).expect(200);
    expect(staff.body.debts).toHaveLength(0);
    // Долг остаётся долгом: в общей сумме он есть.
    const all = await request(server()).get('/debts').set(as()).expect(200);
    expect(all.body.totalOwed).toBe('20.00');

    // Оплата без должника принимается.
    await request(server()).post(`/debts/${debt.id}/payments`).set(as()).send({ type: 'CARD', amount: 4 }).expect(201);

    const g = await guest('Мерген', '+99365000015');
    const linked = await request(server())
      .post(`/debts/${debt.id}/transfer`)
      .set(as())
      .send({ debtorKind: 'CUSTOMER', debtorId: g.id, reason: 'нашёлся' })
      .expect(201);
    expect(linked.body).toMatchObject({ linked: true, debtorId: g.id, remaining: '16.00' });
    expect(linked.body.history.map((h: { action: string }) => h.action)).toEqual(['debt.unlinked', 'debt.linked']);
    expect(linked.body.history[1]).toMatchObject({ from: null, to: { id: g.id } });
  });

  it('погашенный долг не переносится и не отвязывается', async () => {
    await grant('orders.debt');
    const { debt } = await staffDebt();
    await request(server()).post(`/debts/${debt.id}/payments`).set(as()).send({ type: 'CASH', amount: 20 }).expect(201);
    const g = await guest('Мерген', '+99365000016');
    await request(server())
      .post(`/debts/${debt.id}/transfer`)
      .set(as())
      .send({ debtorKind: 'CUSTOMER', debtorId: g.id, reason: 'x' })
      .expect(400);
    await request(server()).post(`/debts/${debt.id}/unlink`).set(as()).send({ reason: 'x' }).expect(400);
  });

  describe('команды кабинета', () => {
    const cmd = (kind: string, payload: Record<string, unknown>) => ({
      id: randomUUID(),
      kind,
      orderId: null,
      payload,
      actorUserId: world.cashierCtx.userId,
      actorName: 'Rasul (cabinet)',
    });

    it('перенос и отвязка командой; повтор той же команды исполняется один раз', async () => {
      await grant('orders.debt');
      const { debt } = await staffDebt();
      const g = await guest('Мерген', '+99365000017');

      const move = cmd('debt.transfer', { debtId: debt.id, debtorKind: 'CUSTOMER', debtorId: g.id, reason: 'из кабинета' });
      const first = await exec.run(move);
      expect(first).toMatchObject({ ok: true, result: { debtId: debt.id, debtorKind: 'CUSTOMER', debtorId: g.id, remaining: 20 } });
      expect(await exec.run(move)).toEqual(first);
      expect(await db().orderEvent.count({ where: { action: 'debt.transferred' } })).toBe(1);
      const ev = await db().orderEvent.findFirstOrThrow({ where: { action: 'debt.transferred' } });
      expect(ev.device).toBe('cabinet');

      const unlink = cmd('debt.unlink', { debtId: debt.id, reason: 'разберёмся' });
      expect(await exec.run(unlink)).toMatchObject({ ok: true, result: { debtId: debt.id, linked: false } });
      expect(await exec.run(unlink)).toMatchObject({ ok: true });
      expect(await db().orderEvent.count({ where: { action: 'debt.unlinked' } })).toBe(1);
      expect((await db().debt.findUniqueOrThrow({ where: { id: debt.id } })).debtorId).toBeNull();
    });

    it('без права — FORBIDDEN; без причины — BAD_COMMAND; чужой долг — NOT_FOUND', async () => {
      await grant('orders.debt');
      const { debt } = await staffDebt();
      expect(await exec.run(cmd('debt.unlink', { debtId: debt.id }))).toMatchObject({ ok: false, errorCode: 'BAD_COMMAND' });
      expect(await exec.run(cmd('debt.unlink', { debtId: randomUUID(), reason: 'x' }))).toMatchObject({ ok: false, errorCode: 'NOT_FOUND' });

      const perm = await db().permission.findUniqueOrThrow({ where: { name: 'orders.debt' } });
      await db().rolePermission.deleteMany({ where: { permissionId: perm.id } });
      expect(await exec.run(cmd('debt.unlink', { debtId: debt.id, reason: 'x' }))).toMatchObject({ ok: false, errorCode: 'FORBIDDEN' });
      expect((await db().debt.findUniqueOrThrow({ where: { id: debt.id } })).debtorId).toBe(world.waiterId);
    });
  });
});

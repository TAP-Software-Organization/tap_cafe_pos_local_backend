import { randomUUID } from 'crypto';
import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';
import { RemoteCommandExecutor, COMMAND_EVENT } from '../src/modules/remote-commands/remote-command.executor';
import { RemoteCommandsService } from '../src/modules/remote-commands/remote-commands.service';
import { SyncClientService } from '../src/modules/sync/sync-client.service';

/// Команды кабинета (8 дек 2026): бокс исполняет их своим кодом — те же
/// проверки, те же права, тот же журнал с админом и «Кабинетом» — и помнит
/// исполненное, чтобы повтор не сделал дело дважды. И «На проверке»: очередь
/// из уже записанного и отметка админа строкой журнала.
describe('команды кабинета и «На проверке»', () => {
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
  const as = (token = cashier) => ({ Authorization: `Bearer ${token}` });

  async function grant(name: string) {
    const permission = await fixture.prisma.permission.upsert({ where: { name }, update: {}, create: { name, groupName: name.split('.')[0] } });
    await fixture.prisma.rolePermission.create({ data: { roleId: world.cashierCtx.roleId, permissionId: permission.id } });
  }

  const order = async () =>
    (
      await request(server())
        .post('/orders')
        .set(as())
        .send({ orderType: 'DINE_IN', tableId: world.assignedTableId, items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 2 }] })
        .expect(201)
    ).body;

  const cmd = (kind: string, payload: Record<string, unknown>, actorUserId = world.cashierCtx.userId) => ({
    id: randomUUID(),
    kind,
    orderId: (payload.orderId as string) ?? null,
    payload,
    actorUserId,
    actorName: 'Rasul (cabinet)',
  });

  it('отменяет заказ кодом кассы, журнал пишет админа и «Кабинет», повтор не исполняется', async () => {
    const o = await order();
    const c = cmd('order.cancel', { orderId: o.id, reason: 'гость ушёл' });
    const first = await exec.run(c);
    expect(first).toMatchObject({ ok: true, result: { orderId: o.id, orderStatus: 'CANCELLED' } });

    const row = await fixture.prisma.order.findUniqueOrThrow({ where: { id: o.id } });
    expect(row).toMatchObject({ orderStatus: 'CANCELLED', cancelledReason: 'гость ушёл', cancelledBy: world.cashierCtx.userId });
    const ev = await fixture.prisma.orderEvent.findFirstOrThrow({ where: { orderId: o.id, action: 'order.cancelled' } });
    expect(ev).toMatchObject({ actorUserId: world.cashierCtx.userId, device: 'cabinet', actorRole: 'CASHIER' });

    // Облако не дождалось ответа и выдало снова: бокс отвечает записанным.
    expect(await exec.run(c)).toEqual(first);
    expect(await fixture.prisma.orderEvent.count({ where: { orderId: o.id, action: 'order.cancelled' } })).toBe(1);
    expect(await fixture.prisma.orderEvent.findUnique({ where: { id: c.id } })).toMatchObject({ action: COMMAND_EVENT, device: 'cabinet' });
  });

  it('правила кассы действуют: закрытый заказ не отменить, и это ответ, а не падение', async () => {
    const o = await order();
    await fixture.prisma.order.update({ where: { id: o.id }, data: { orderStatus: 'CLOSED', closedAt: new Date() } });
    const out = await exec.run(cmd('order.cancel', { orderId: o.id, reason: 'x' }));
    expect(out).toMatchObject({ ok: false, errorCode: 'REFUSED' });
    expect(out.error).toMatch(/cancel/i);
  });

  it('без права — отказ, и заказ не тронут; чужого логина на боксе нет — так и сказано', async () => {
    const o = await order();
    const forbidden = await exec.run(cmd('order.cancel', { orderId: o.id, reason: 'x' }, world.kitchenCtx.userId));
    expect(forbidden).toMatchObject({ ok: false, errorCode: 'FORBIDDEN' });
    const stranger = await exec.run(cmd('order.cancel', { orderId: o.id, reason: 'x' }, randomUUID()));
    expect(stranger).toMatchObject({ ok: false, errorCode: 'ACTOR_NOT_ON_BOX' });
    expect((await fixture.prisma.order.findUniqueOrThrow({ where: { id: o.id } })).orderStatus).not.toBe('CANCELLED');
    const bad = await exec.run({ ...cmd('order.cancel', { orderId: o.id }), kind: 'order.explode' });
    expect(bad).toMatchObject({ ok: false, errorCode: 'BAD_COMMAND' });
  });

  it('снимает блюдо после кухни, ставит скидку и пересаживает', async () => {
    const o = await order();
    const item = o.items[0];
    await fixture.prisma.orderItem.update({ where: { id: item.id }, data: { printedAt: new Date(), lockedAt: new Date() } });
    expect(await exec.run(cmd('item.cancel', { orderId: o.id, itemId: item.id, chargeGuest: false, reason: 'QUALITY', note: 'холодный' }))).toMatchObject({ ok: true });
    const it1 = await fixture.prisma.orderItem.findUniqueOrThrow({ where: { id: item.id } });
    expect(it1).toMatchObject({ cancelReason: 'QUALITY', cancelNote: 'холодный', chargeGuest: false });
    expect(it1.cancelledAt).not.toBeNull();

    const o2 = await order();
    const staff = await fixture.prisma.serviceCharge.create({
      data: { branchId: world.branchId, name: 'Staff', nameRu: 'Персонал −20%', direction: 'DISCOUNT', chargeType: 'PERCENT', amount: 20 },
    });
    expect(await exec.run(cmd('order.services', { orderId: o2.id, serviceChargeIds: [staff.id] }))).toMatchObject({ ok: true });
    expect(await fixture.prisma.orderServiceCharge.count({ where: { orderId: o2.id, direction: 'DISCOUNT' } })).toBe(1);

    const moved = await exec.run(cmd('order.move_table', { orderId: o2.id, tableId: world.otherTableId }));
    expect(moved).toMatchObject({ ok: true });
    expect((await fixture.prisma.order.findUniqueOrThrow({ where: { id: o2.id } })).tableId).toBe(world.otherTableId);
  });

  it('«На проверке»: только админу; отмена после кухни и скидка в очереди; отметка уводит пункт', async () => {
    const o = await order();
    const item = o.items[0];
    await fixture.prisma.orderItem.update({ where: { id: item.id }, data: { printedAt: new Date() } });
    await exec.run(cmd('item.cancel', { orderId: o.id, itemId: item.id, chargeGuest: false, reason: 'WRONG_ITEM' }));
    const staff = await fixture.prisma.serviceCharge.create({
      data: { branchId: world.branchId, name: 'Staff', direction: 'DISCOUNT', chargeType: 'PERCENT', amount: 20 },
    });
    const o2 = await order();
    await exec.run(cmd('order.services', { orderId: o2.id, serviceChargeIds: [staff.id] }));
    // Сняли скидку назад — снятие скидки не повод для проверки, снятие услуги — повод.
    await exec.run(cmd('order.services', { orderId: o2.id, serviceChargeIds: [] }));
    const fee = await fixture.prisma.serviceCharge.create({
      data: { branchId: world.branchId, name: 'Service', direction: 'CHARGE', chargeType: 'PERCENT', amount: 10 },
    });
    await exec.run(cmd('order.services', { orderId: o2.id, serviceChargeIds: [fee.id, staff.id] }));
    await exec.run(cmd('order.services', { orderId: o2.id, serviceChargeIds: [staff.id], note: 'гость недоволен' }));

    await request(server()).get('/review').set(as()).expect(403);
    await grant('reports.view');

    const open = (await request(server()).get('/review').set(as()).expect(200)).body;
    const kinds = open.items.map((i: any) => i.kind).sort();
    expect(kinds).toEqual(['DISCOUNT', 'LINE_CANCEL', 'SERVICE_WAIVED']);
    const line = open.items.find((i: any) => i.kind === 'LINE_CANCEL');
    expect(line).toMatchObject({ orderId: o.id, reason: 'WRONG_ITEM', who: 'Cashier' });
    expect(open.items.find((i: any) => i.kind === 'SERVICE_WAIVED')).toMatchObject({ note: 'гость недоволен' });

    await request(server())
      .post('/review/mark')
      .set(as())
      .send({ key: line.key, status: 'QUESTION', note: 'почему?', orderId: o.id })
      .expect(201);
    const disc = open.items.find((i: any) => i.kind === 'DISCOUNT');
    // Из кабинета — та же отметка, командой.
    expect(await exec.run(cmd('review.mark', { key: disc.key, status: 'CHECKED', orderId: o2.id }))).toMatchObject({ ok: true });

    const after = (await request(server()).get('/review').set(as()).expect(200)).body;
    expect(after.items.map((i: any) => i.kind)).toEqual(['SERVICE_WAIVED']);
    const q = (await request(server()).get('/review?filter=question').set(as()).expect(200)).body;
    expect(q.items).toHaveLength(1);
    expect(q.items[0].review).toMatchObject({ status: 'QUESTION', note: 'почему?', by: 'Cashier' });
    const checked = (await request(server()).get('/review?filter=checked').set(as()).expect(200)).body;
    expect(checked.items.map((i: any) => i.key)).toEqual([disc.key]);
  });

  it('забирает команды из облака, исполняет и отвечает; без синка не ходит никуда', async () => {
    const poller = fixture.app.get(RemoteCommandsService);
    const sync = fixture.app.get(SyncClientService);
    const o = await order();
    const c = cmd('order.print_bill', { orderId: o.id });
    const calls: { url: string; init?: any }[] = [];
    const realFetch = global.fetch;
    global.fetch = (async (url: string, init?: any) => {
      calls.push({ url, init });
      if (url.endsWith('/sync/commands')) return new Response(JSON.stringify({ commands: [c] }), { status: 200 });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as any;
    const spy = jest.spyOn(sync, 'commandEndpoint');
    try {
      spy.mockReturnValue(null);
      expect(await poller.pollOnce()).toBe(0);
      expect(calls).toHaveLength(0);

      spy.mockReturnValue({ remoteUrl: 'https://cloud.test/api', branchToken: 'tok', selfNode: 'box-1', schema: null });
      expect(await poller.pollOnce()).toBe(1);
      expect(calls[0].init.headers).toMatchObject({ authorization: 'Bearer tok', 'x-sync-node': 'box-1' });
      expect(calls[1].url).toBe(`https://cloud.test/api/sync/commands/${c.id}/result`);
      expect(JSON.parse(calls[1].init.body)).toMatchObject({ ok: true, result: { orderId: o.id, printed: true } });
      expect((await fixture.prisma.order.findUniqueOrThrow({ where: { id: o.id } })).billRequestedAt).not.toBeNull();
    } finally {
      spy.mockRestore();
      global.fetch = realFetch;
    }
  });
});

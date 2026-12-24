import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';
import { SyncEngineService } from '../src/modules/sync/sync-engine.service';
import { OutboxEntry } from '../src/modules/sync/sync.types';

/// Расул, 24 дек 2026: залы и столы расставляют перетаскиванием, и порядок
/// один на всех экранах; удалённое исчезает отовсюду, а старые заказы
/// по-прежнему помнят свой стол.
describe('порядок и удаление залов и столов', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let token: string;
  let hallId: string;

  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    token = fixture.tokenFor(world.cashierCtx);
    hallId = (await fixture.prisma.hall.findFirstOrThrow({ where: { branchId: world.branchId } })).id;
  });

  const call = (method: 'get' | 'post' | 'put' | 'patch' | 'delete', url: string) =>
    request(fixture.app.getHttpServer())[method](url).set('Authorization', `Bearer ${token}`);
  const newHall = async (name: string) =>
    (await call('post', '/tables/halls').send({ name }).expect(201)).body as { id: string };
  const newTable = async (hall: string, name: string) =>
    (await call('post', '/tables/tables').send({ hallId: hall, name }).expect(201)).body as { id: string };
  const names = (rows: { name: string }[]) => rows.map((r) => r.name);
  const order = (tableId: string) =>
    call('post', '/orders').send({
      orderType: 'DINE_IN',
      tableId,
      items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
    });
  const closeAll = () =>
    fixture.prisma.order.updateMany({ data: { orderStatus: 'CLOSED', closedAt: new Date() } });
  /// Всё, откуда приложения берут залы и столы: касса, официант, планшет.
  const everywhere = async () => {
    const [halls, tables, plan, pubHalls, pubTables, pubPlan] = await Promise.all([
      call('get', '/tables/halls').expect(200),
      call('get', '/tables/tables').expect(200),
      call('get', '/tables/floor-plan').expect(200),
      call('get', '/public/halls').expect(200),
      call('get', '/public/tables').expect(200),
      call('get', '/public/floor-plan').expect(200),
    ]);
    const flat = (p: { halls: { tables: { name: string }[] }[] }) => p.halls.flatMap((h) => names(h.tables));
    return {
      halls: [names(halls.body), names(plan.body.halls), names(pubHalls.body), names(pubPlan.body.halls)],
      tables: [names(tables.body), flat(plan.body), names(pubTables.body), flat(pubPlan.body)],
    };
  };

  describe('порядок', () => {
    it('пока ничего не двигали — по имени, как раньше', async () => {
      await newHall('Бар');
      await newTable(hallId, 'Table 10');
      const seen = await everywhere();
      for (const list of seen.halls) expect(list).toEqual(['Hall', 'Бар']);
      for (const list of seen.tables) expect(list).toEqual(['Table 1', 'Table 2', 'Table 10']);
    });

    it('расставленный порядок одинаков во всех списках, новый встаёт последним', async () => {
      const bar = await newHall('Бар');
      const b1 = await newTable(bar.id, 'Б1');
      await call('put', '/tables/halls/order').send({ ids: [bar.id, hallId] }).expect(200);
      await call('put', `/tables/halls/${hallId}/tables/order`)
        .send({ ids: [world.otherTableId, world.assignedTableId] })
        .expect(200);
      await newHall('Аллея');
      await newTable(hallId, 'Table 0');

      const seen = await everywhere();
      for (const list of seen.halls) expect(list).toEqual(['Бар', 'Hall', 'Аллея']);
      for (const list of seen.tables) expect(list).toEqual(['Б1', 'Table 2', 'Table 1', 'Table 0']);
      expect(b1.id).toBeTruthy();
    });

    it('повтор того же запроса не кладёт в очередь синхронизации ничего', async () => {
      const ids = [world.otherTableId, world.assignedTableId];
      const send = () => call('put', `/tables/halls/${hallId}/tables/order`).send({ ids }).expect(200);
      await send();
      const count = async () =>
        Number((await fixture.prisma.$queryRawUnsafe<{ n: bigint }[]>('SELECT count(*) AS n FROM sync_outbox'))[0].n);
      const before = await count();
      await send();
      expect(await count()).toBe(before);
    });

    it('стол чужого зала порядок этого зала не трогает', async () => {
      const bar = await newHall('Бар');
      const b1 = await newTable(bar.id, 'Б1');
      await call('put', `/tables/halls/${hallId}/tables/order`).send({ ids: [b1.id, world.otherTableId] }).expect(200);
      const kept = await fixture.prisma.diningTable.findUniqueOrThrow({ where: { id: b1.id } });
      expect(kept).toMatchObject({ hallId: bar.id, sortOrder: 0 });
    });

    it('пустой список и не-id — 400, без прав — 403', async () => {
      await call('put', '/tables/halls/order').send({ ids: [] }).expect(400);
      await call('put', '/tables/halls/order').send({ ids: ['зал'] }).expect(400);
      await request(fixture.app.getHttpServer())
        .put('/tables/halls/order')
        .set('Authorization', `Bearer ${fixture.tokenFor(world.kitchenCtx)}`)
        .send({ ids: [hallId] })
        .expect(403);
    });
  });

  describe('удаление', () => {
    it('стол исчезает из всех списков, а старый заказ его помнит', async () => {
      const bill = (await order(world.otherTableId).expect(201)).body;
      await closeAll();
      await call('delete', `/tables/tables/${world.otherTableId}`).expect(200);

      const seen = await everywhere();
      for (const list of seen.tables) expect(list).toEqual(['Table 1']);
      const kept = await fixture.prisma.order.findUniqueOrThrow({
        where: { id: bill.id },
        include: { table: true },
      });
      expect(kept.table?.name).toBe('Table 2');
      expect(kept.table?.deletedAt).not.toBeNull();
      // Повтор после обрыва связи — не ошибка.
      await call('delete', `/tables/tables/${world.otherTableId}`).expect(200);
    });

    it('зал уносит с собой столы и официантов за ними', async () => {
      const bar = await newHall('Бар');
      await call('delete', `/tables/halls/${hallId}`).expect(200);

      const seen = await everywhere();
      for (const list of seen.halls) expect(list).toEqual(['Бар']);
      for (const list of seen.tables) expect(list).toEqual([]);
      expect(await fixture.prisma.waiterTableAssignment.count()).toBe(0);
      expect(await fixture.prisma.diningTable.count()).toBe(2);
      // Старые приложения отметки не знают, но выключенный зал прячут сами.
      expect(await fixture.prisma.hall.findUniqueOrThrow({ where: { id: hallId } })).toMatchObject({ isActive: false });
      await call('delete', `/tables/halls/${hallId}`).expect(200);
      await call('patch', `/tables/halls/${hallId}`).send({ name: 'x' }).expect(404);
      await call('post', '/tables/tables').send({ hallId, name: 'x' }).expect(404);
      expect(bar.id).toBeTruthy();
    });

    it('с открытым заказом не удаляется ни стол, ни его зал — и сказано почему', async () => {
      await order(world.assignedTableId).expect(201);
      const table = await call('delete', `/tables/tables/${world.assignedTableId}`).expect(409);
      expect(table.body.message).toContain('Table 1');
      expect(table.body.message).toContain('открыт заказ');
      await call('delete', `/tables/halls/${hallId}`).expect(409);
      // Свободный сосед удаляется.
      await call('delete', `/tables/tables/${world.otherTableId}`).expect(200);
    });

    it('стол, сдвинутый с занятым, держит чужой счёт', async () => {
      await call('post', `/tables/tables/${world.assignedTableId}/join`).send({ tableIds: [world.otherTableId] }).expect(201);
      await order(world.assignedTableId).expect(201);
      await call('delete', `/tables/tables/${world.otherTableId}`).expect(409);
    });

    it('у удалённого головного стола сдвинутые снова сами по себе', async () => {
      await call('post', `/tables/tables/${world.assignedTableId}/join`).send({ tableIds: [world.otherTableId] }).expect(201);
      await call('delete', `/tables/tables/${world.assignedTableId}`).expect(200);
      const left = (await call('get', '/tables/tables').expect(200)).body;
      expect(left).toMatchObject([{ name: 'Table 2', parentTableId: null, status: 'FREE' }]);
    });

    it('с идущим временем и с будущей бронью стол не удаляется, с прошедшей — удаляется', async () => {
      const game = await fixture.prisma.tableSession.create({
        data: { branchId: world.branchId, tableId: world.otherTableId },
      });
      expect((await call('delete', `/tables/tables/${world.otherTableId}`).expect(409)).body.message).toContain('время');
      await fixture.prisma.tableSession.update({ where: { id: game.id }, data: { status: 'CLOSED', closedAt: new Date() } });

      const booking = await fixture.prisma.reservation.create({
        data: {
          branchId: world.branchId,
          tableId: world.otherTableId,
          customerNameSnapshot: 'Aman',
          customerPhoneSnapshot: '+99365000000',
          guestsCount: 2,
          reservedFor: new Date(Date.now() + 24 * 3600_000),
          durationMinutes: 90,
          status: 'CONFIRMED',
        },
      });
      expect((await call('delete', `/tables/tables/${world.otherTableId}`).expect(409)).body.message).toContain('бронь');
      await fixture.prisma.reservation.update({
        where: { id: booking.id },
        data: { reservedFor: new Date(Date.now() - 5 * 3600_000) },
      });
      await call('delete', `/tables/tables/${world.otherTableId}`).expect(200);
    });

    it('на удалённый стол не открыть счёт ни кассе, ни планшету гостя', async () => {
      await call('delete', `/tables/tables/${world.otherTableId}`).expect(200);
      await order(world.otherTableId).expect(400);
      await call('post', `/tables/${world.otherTableId}/call-waiter`).expect(404);
    });
  });

  /// Строка из облака: стол или зал, каким его видит кабинет.
  describe('из облака', () => {
    let entry = 0n;
    const fromCloud = async (tableName: 'halls' | 'tables', id: string, over: Record<string, unknown>) => {
      const [{ row }] = await fixture.prisma.$queryRawUnsafe<{ row: Record<string, unknown> }[]>(
        `SELECT to_jsonb(t) AS row FROM "${tableName}" t WHERE id = $1::uuid`,
        id,
      );
      entry += 1n;
      const e: OutboxEntry = {
        id: entry,
        tableName,
        rowPk: JSON.stringify({ id }),
        op: 'UPDATE',
        payload: { ...row, ...over },
        rowVersion: 99n,
        origin: 'remote',
        occurredAt: new Date(Date.now() + 60_000),
      } as OutboxEntry;
      await fixture.app.get(SyncEngineService).apply([e]);
    };
    const row = (id: string) => fixture.prisma.diningTable.findUniqueOrThrow({ where: { id } });

    it('перестановка в кабинете не освобождает занятый стол и не разнимает сдвинутые', async () => {
      await call('post', `/tables/tables/${world.assignedTableId}/join`).send({ tableIds: [world.otherTableId] }).expect(201);
      await order(world.assignedTableId).expect(201);
      for (const id of [world.assignedTableId, world.otherTableId]) {
        await fromCloud('tables', id, { sort_order: 5, status: 'FREE', parent_table_id: null });
      }
      expect(await row(world.assignedTableId)).toMatchObject({ sortOrder: 5, status: 'OCCUPIED' });
      expect(await row(world.otherTableId)).toMatchObject({
        sortOrder: 5,
        status: 'OCCUPIED',
        parentTableId: world.assignedTableId,
      });
    });

    it('и не занимает свободный', async () => {
      await fromCloud('tables', world.otherTableId, { sort_order: 2, status: 'OCCUPIED' });
      expect(await row(world.otherTableId)).toMatchObject({ sortOrder: 2, status: 'FREE' });
    });

    it('«стол освободился» из облака принимается, когда за столом никого', async () => {
      await order(world.otherTableId).expect(201);
      await closeAll();
      await fromCloud('tables', world.otherTableId, { status: 'FREE' });
      expect(await row(world.otherTableId)).toMatchObject({ status: 'FREE' });
    });

    it('зал удалили в кабинете, пока за столом сидели: счёт виден, пока не закрыт', async () => {
      await order(world.assignedTableId).expect(201);
      const deleted_at = new Date().toISOString();
      for (const id of [world.assignedTableId, world.otherTableId]) await fromCloud('tables', id, { deleted_at });
      await fromCloud('halls', hallId, { deleted_at, is_active: false });

      let seen = await everywhere();
      for (const list of seen.halls) expect(list).toEqual(['Hall']);
      for (const list of seen.tables) expect(list).toEqual(['Table 1']);
      // Дозаказ за живым столом проходит.
      await order(world.assignedTableId).expect(201);

      await closeAll();
      seen = await everywhere();
      for (const list of seen.halls) expect(list).toEqual([]);
      for (const list of seen.tables) expect(list).toEqual([]);
    });

    it('настоящее удаление из облака (прежний кабинет) по-прежнему применяется', async () => {
      const id = world.otherTableId;
      const res = await fixture.app.get(SyncEngineService).apply([
        {
          id: 1n,
          tableName: 'tables',
          rowPk: JSON.stringify({ id }),
          op: 'DELETE',
          payload: null,
          rowVersion: 99n,
          origin: 'remote',
          occurredAt: new Date(Date.now() + 60_000),
        } as unknown as OutboxEntry,
      ]);
      expect(res).toBeTruthy();
      expect(await fixture.prisma.diningTable.findUnique({ where: { id } })).toBeNull();
    });
  });
});

import { randomUUID } from 'crypto';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';
import { SyncEngineService } from '../src/modules/sync/sync-engine.service';
import { OutboxEntry } from '../src/modules/sync/sync.types';

/// Отставший поток должен доехать целиком, а не первой записью на строку.
///
/// `sync_row_state.updated_at` — те часы, по которым правило «последняя
/// запись побеждает» решает, кто новее. Пока его ставили временем
/// применения, а не временем события, всё, что приходило пачкой с опозданием,
/// терялось: первая запись по строке ложилась и помечала строку сегодняшним
/// числом, а каждая следующая — с её собственным, вчерашним — читалась как
/// устаревший дубль и молча пропускалась.
///
/// В обычной работе это не видно: между двумя изменениями строки проходит
/// больше времени, чем между изменением и его применением. Видно на
/// повторе — после простоя, после разбора отложенных записей, после
/// починки схемы. 20–23 ноября так потерялись две отмены блюд: записи
/// закрылись «решёнными», а данные не применились.
describe('a backlog for one row', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let engine: SyncEngineService;

  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    engine = fixture.app.get(SyncEngineService);
  });

  const DAY = 24 * 60 * 60 * 1000;
  const longAgo = new Date(Date.now() - 3 * DAY);
  const slightlyLater = new Date(longAgo.getTime() + 60_000);

  // Зал, а не заказ: у заказа своя машинерия — номер в смене, досчёт
  // счётчика, спасение при столкновении номеров, — и каждая из них пишет
  // строку ещё раз, уже от своего имени. Проверять надо сам движок, и для
  // этого нужна самая обыкновенная синхронизируемая строка.
  const hall = (id: string, over: Record<string, unknown> = {}) => ({
    id,
    branch_id: world.branchId,
    name: 'Зал у окна',
    is_active: true,
    ...over,
  });

  const entry = (
    id: bigint,
    payload: Record<string, unknown>,
    op: 'INSERT' | 'UPDATE',
    occurredAt: Date,
  ): OutboxEntry => ({
    id,
    tableName: 'halls',
    // Ровно так, как его пишет база: jsonb печатается с пробелом после
    // двоеточия. `JSON.stringify` даёт {"id":"…"} без пробела, состояние
    // строки по такому ключу не находится, и правило «последняя запись
    // побеждает» молча выключается — каждая запись применяется поверх
    // предыдущей. Ключ сравнивается текстом, поэтому пробел решает.
    rowPk: `{"id": "${String(payload['id'])}"}`,
    op,
    payload,
    rowVersion: op === 'INSERT' ? 1 : 2,
    origin: 'remote',
    occurredAt,
  });

  const rowState = (id: string) =>
    fixture.prisma.syncRowState.findFirstOrThrow({
      where: { tableName: 'halls', rowPk: { contains: id } },
    });

  it('помнит время события, а не время применения', async () => {
    const id = randomUUID();

    await engine.apply([entry(1n, hall(id), 'INSERT', longAgo)]);

    // Ровно та секунда, когда изменение произошло на другом узле. Если здесь
    // окажется «сейчас» — всё, что придёт следом с более ранним временем,
    // будет отброшено как устаревшее.
    const st = await rowState(id);
    expect(st.origin).not.toBe('local');
    expect(st.updatedAt.toISOString()).toBe(longAgo.toISOString());
  });

  it('применяет всю пачку по одной строке, а не только первую запись', async () => {
    const id = randomUUID();

    await engine.apply([
      entry(1n, hall(id), 'INSERT', longAgo),
      entry(2n, hall(id, { name: 'Терраса' }), 'UPDATE', slightlyLater),
    ]);

    const row = await fixture.prisma.hall.findUniqueOrThrow({ where: { id } });
    expect(row.name).toBe('Терраса');
    expect((await rowState(id)).updatedAt.toISOString()).toBe(slightlyLater.toISOString());
  });

  it('запись, которая и правда старее применённой, по-прежнему не побеждает', async () => {
    const id = randomUUID();

    await engine.apply([
      entry(2n, hall(id, { name: 'Терраса' }), 'INSERT', slightlyLater),
      entry(1n, hall(id, { name: 'Зал у окна' }), 'UPDATE', longAgo),
    ]);

    const row = await fixture.prisma.hall.findUniqueOrThrow({ where: { id } });
    expect(row.name).toBe('Терраса');
  });
});

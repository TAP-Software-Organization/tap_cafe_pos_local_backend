import { RealtimeGateway } from '../src/modules/realtime/realtime.gateway';
import { SyncEngineService } from '../src/modules/sync/sync-engine.service';
import { OutboxEntry } from '../src/modules/sync/sync.types';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// An order placed from home lands here by replication, not through the API.
/// Nothing in this process used to hear about it: OrdersService is bypassed,
/// so its push never fired, and the capture trigger stays silent for a peer's
/// row on purpose — writing it to the outbox would send the change straight
/// back. The till showed the order only to whoever thought to refresh.
describe('an order that arrives by sync', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let engine: SyncEngineService;
  let pushed: { ids: string[]; payload: unknown }[];

  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    engine = fixture.app.get(SyncEngineService);

    pushed = [];
    const realtime = fixture.app.get(RealtimeGateway);
    jest
      .spyOn(realtime, 'notifyUsers')
      .mockImplementation((ids: string[], payload: unknown) => {
        pushed.push({ ids, payload });
      });
  });

  /// An order row exactly as replication delivers it: the table is data, the
  /// row is json, and the primary key travels as canonical json text.
  function orderEntry(
    id: string,
    orderNumber: number,
    overrides: Record<string, unknown> = {},
  ): OutboxEntry {
    return {
      id: 1n,
      tableName: 'orders',
      rowPk: JSON.stringify({ id }),
      op: 'INSERT',
      payload: {
        id,
        branch_id: world.branchId,
        tenant_id: world.tenantId,
        order_number: orderNumber,
        order_type: 'DELIVERY',
        order_status: 'PENDING',
        delivery_address: 'Ashgabat, Garassyzlyk 145',
        subtotal: '50',
        total: '50',
        delivery_fee: 0,
        created_at: new Date().toISOString(),
        ...overrides,
      },
      rowVersion: 1,
      origin: 'remote',
      occurredAt: new Date(),
    };
  }

  const settle = () => new Promise((resolve) => setTimeout(resolve, 250));

  it('tells the till, the way a locally created one does', async () => {
    await engine.apply([orderEntry('11111111-1111-4111-8111-111111111111', 900)]);
    await settle();

    expect(pushed).toHaveLength(1);
    const payload = pushed[0].payload as { type: string };
    expect(payload.type).toBe('NEW_ORDER_PENDING');
    expect(pushed[0].ids.length).toBeGreaterThan(0);
  });

  it('lands the order itself, whatever the announcement does', async () => {
    const id = '22222222-2222-4222-8222-222222222222';

    await engine.apply([orderEntry(id, 901)]);

    const order = await fixture.prisma.order.findUnique({ where: { id } });
    expect(order?.orderNumber).toBe(901);
  });

  it('says nothing about rows that are not orders', async () => {
    const entry: OutboxEntry = {
      id: 2n,
      tableName: 'dishes',
      rowPk: JSON.stringify({ id: world.dishId }),
      op: 'INSERT',
      payload: { id: world.dishId, name_en: 'Renamed' },
      rowVersion: 2,
      origin: 'remote',
      occurredAt: new Date(),
    };

    await engine.apply([entry]);
    await settle();

    expect(pushed).toHaveLength(0);
  });

  it('announces an order once, not once per row of it', async () => {
    const id = '33333333-3333-4333-8333-333333333333';

    await engine.apply([orderEntry(id, 902), orderEntry(id, 902)]);
    await settle();

    expect(pushed).toHaveLength(1);
  });

  it('is quiet when replication merely updates an order', async () => {
    // A status moving along on the remote is not something to interrupt a
    // cashier for; only an order turning up is.
    const id = '44444444-4444-4444-8444-444444444444';
    await engine.apply([orderEntry(id, 903)]);
    await settle();
    pushed = [];

    await engine.apply([
      { ...orderEntry(id, 903, { order_status: 'OPEN' }), op: 'UPDATE', rowVersion: 2 },
    ]);
    await settle();

    expect(pushed).toHaveLength(0);
  });
});

import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';
import { SyncEngineService } from '../src/modules/sync/sync-engine.service';
import type { OutboxEntry } from '../src/modules/sync/sync.types';

/// An arrival or a write-off taken back in the cabinet, as the box sees it.
///
/// The cloud deletes nothing (SYNC-CONTRACT R10): it writes the document's own
/// movements again with the opposite sign and `source_seq = 1`, and they come
/// down the ordinary sync stream. The box has to land them and then read its
/// shelf, its cost and its reports as if the document had never been typed.
describe('a stock document cancelled in the cabinet', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let token: string;
  let riceId: string;

  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    token = fixture.tokenFor(world.cashierCtx);
    await fixture.prisma.storagePlace.create({
      data: { branchId: world.branchId, warehouseId: world.warehouseId, nameEn: 'Store room', isDefault: true },
    });
    riceId = (
      await fixture.prisma.stockProduct.create({
        data: { branchId: world.branchId, tenantId: world.tenantId, nameEn: 'Rice', baseUnit: 'G' },
      })
    ).id;
  });

  const server = () => fixture.app.getHttpServer();
  const as = (r: request.Test) => r.set('Authorization', `Bearer ${token}`);
  const receive = async (quantity: number, unitPrice: number) =>
    (
      await as(request(server()).post('/stock/receive'))
        .send({ lines: [{ productId: riceId, quantity, unitPrice }] })
        .expect(201)
    ).body;
  const rice = async () =>
    (await as(request(server()).get('/stock/balances')).expect(200)).body.find((b: any) => b.id === riceId);
  const last = (reason: 'PURCHASE' | 'WASTE') =>
    fixture.prisma.stockMovement.findFirstOrThrow({ where: { reason }, orderBy: { createdAt: 'desc' } });

  let seq = 0n;
  /** The cloud's cancelling row, through the box's own sync engine. */
  const cancel = async (of: Awaited<ReturnType<typeof last>>, id = crypto.randomUUID()) => {
    const at = new Date();
    const entry: OutboxEntry = {
      id: ++seq,
      tableName: 'stock_movements',
      rowPk: JSON.stringify({ id }),
      op: 'INSERT',
      payload: {
        id,
        branch_id: of.branchId,
        storage_place_id: of.storagePlaceId,
        product_id: of.productId,
        qty_delta: of.qtyDelta.negated().toString(),
        value_delta: of.valueDelta.negated().toString(),
        reason: of.reason,
        waste_reason: of.wasteReason,
        source_kind: of.sourceKind,
        source_id: of.sourceId,
        source_seq: 1,
        note: 'typed twice',
        occurred_at: of.occurredAt.toISOString(),
        created_at: at.toISOString(),
        created_by: world.cashierCtx.userId,
      },
      rowVersion: 1,
      origin: 'remote',
      occurredAt: at,
    };
    return fixture.app.get(SyncEngineService).apply([entry], 'remote');
  };

  it('takes the goods and their price off the shelf', async () => {
    await receive(1000, 0.02);
    await receive(1000, 0.08);
    expect(Number((await rice()).avgCost)).toBeCloseTo(0.05, 6);

    expect(await cancel(await last('PURCHASE'))).toMatchObject({ applied: 1, parked: 0, conflicts: 0 });

    const now = await rice();
    expect(Number(now.onHand)).toBe(1000);
    expect(Number(now.avgCost)).toBeCloseTo(0.02, 6);
  });

  it('does not offer the cancelled price as the last one', async () => {
    await receive(1000, 0.02);
    await receive(1000, 0.08);
    await cancel(await last('PURCHASE'));

    const options = (await as(request(server()).get('/stock/receiving-options')).expect(200)).body;
    const row = options.products.find((p: any) => p.id === riceId);
    expect(JSON.stringify(row)).toContain('0.02');
    expect(JSON.stringify(row)).not.toContain('0.08');
  });

  it('says on the invoice who took it back and why', async () => {
    await receive(1000, 0.02);
    await receive(1000, 0.08);
    const doomed = await last('PURCHASE');
    await cancel(doomed);

    const list = (await as(request(server()).get('/stock/invoices')).expect(200)).body;
    expect(list).toHaveLength(2);
    expect(list.filter((i: any) => i.cancelled)).toHaveLength(1);
    const gone = list.find((i: any) => i.cancelled);
    expect(gone.cancelled).toMatchObject({ note: 'typed twice' });
    const one = (await as(request(server()).get(`/stock/invoices/${gone.id}`)).expect(200)).body;
    expect(one.cancelled.note).toBe('typed twice');
    expect(one.lines.map((l: any) => l.id)).toContain(doomed.sourceId);
  });

  it('gives a write-off back at the price the goods had, and not for free', async () => {
    await receive(1000, 0.02);
    await as(request(server()).post('/stock/write-off'))
      .send({ productId: riceId, quantity: 400, reason: 'SPOILED' })
      .expect(201);
    expect(Number((await rice()).onHand)).toBe(600);

    await cancel(await last('WASTE'));

    const now = await rice();
    expect(Number(now.onHand)).toBe(1000);
    expect(Number(now.avgCost)).toBeCloseTo(0.02, 6);
    const waste = (await as(request(server()).get(`/reports/stock/waste`)).expect(200)).body;
    expect(waste.byProduct).toEqual([]);
    expect(waste.byReason).toEqual([]);
  });

  it('lands the same cancellation once, however often it is delivered', async () => {
    await receive(1000, 0.02);
    const of = await last('PURCHASE');
    const id = crypto.randomUUID();
    await cancel(of, id);
    await cancel(of, id);

    expect(Number((await rice()).onHand)).toBe(0);
    expect(await fixture.prisma.stockMovement.count({ where: { sourceId: of.sourceId } })).toBe(2);
  });
});

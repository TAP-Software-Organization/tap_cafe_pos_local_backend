import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';
import { StockCatalogService } from '../src/modules/stock/stock-catalog.service';
import { StockLedgerService } from '../src/modules/stock/stock-ledger.service';
import { ProfitService } from '../src/modules/accounting/profit.service';

/// Кафе обнулило склад и вводит количество и цены заново (Расул, 15 дек 2026,
/// Lounge Bar). Старые приходы остаются в журнале, но цену больше не дают, а
/// само обнуление — не убыток.
describe('склад начат заново', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let token: string;
  let placeId: string;
  let meat: string;
  let salt: string;
  const RESET = new Date(Date.now() - 60_000);
  const before = (min: number) => new Date(RESET.getTime() - min * 60_000);

  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());

  const move = (productId: string, qty: number, value: number, reason: any, occurredAt: Date) =>
    fixture.prisma.stockMovement.create({
      data: {
        id: randomUUID(), branchId: world.branchId, storagePlaceId: placeId, productId,
        qtyDelta: qty, valueDelta: value, reason,
        sourceKind: reason === 'PURCHASE' ? 'PURCHASE_LINE' : reason === 'SALE' ? 'ORDER_ITEM' : 'COUNT_LINE',
        sourceId: randomUUID(), occurredAt,
      },
    });

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    token = fixture.tokenFor(world.cashierCtx);
    placeId = (
      await fixture.prisma.storagePlace.create({
        data: { branchId: world.branchId, warehouseId: world.warehouseId, nameEn: 'Kitchen', isDefault: true },
      })
    ).id;
    const product = async (nameEn: string) =>
      (await fixture.prisma.stockProduct.create({
        data: { branchId: world.branchId, tenantId: world.tenantId, nameEn, baseUnit: 'G' },
      })).id;
    meat = await product('Meat');
    salt = await product('Salt');
    // Мясо: приход с лишними нулями, потом продажа. Соль: только продажа, в минусе.
    await move(meat, 1000, 320000, 'PURCHASE', before(120));
    await move(meat, -300, 0, 'SALE', before(60));
    await move(salt, -50, 0, 'SALE', before(60));
  });

  /** То, что делает скрипт обнуления. */
  const restart = async () => {
    await move(meat, -700, -224000, 'COUNT_ADJ', RESET);
    await move(salt, 50, 0, 'COUNT_ADJ', RESET);
    await fixture.prisma.stockProduct.updateMany({
      where: { id: { in: [meat, salt] } },
      data: { costFrom: RESET },
    });
  };
  const costs = async () => {
    const m = await fixture.app.get(StockCatalogService).averageCosts(world.branchId);
    return { meat: Number(m.get(meat) ?? 0), salt: Number(m.get(salt) ?? 0) };
  };
  const get = async (path: string) =>
    (await request(fixture.app.getHttpServer()).get(path).set('Authorization', `Bearer ${token}`).expect(200)).body;

  it('без отметки всё как раньше: цена по всему журналу', async () => {
    expect(await costs()).toEqual({ meat: 320, salt: 0 });
  });

  it('после обнуления остаток ноль и цены нет', async () => {
    await restart();
    expect(await costs()).toEqual({ meat: 0, salt: 0 });
    const ledger = fixture.app.get(StockLedgerService);
    expect(Number(await ledger.balance(meat))).toBe(0);
    expect(Number(await ledger.balance(salt))).toBe(0);
    expect(Number(await ledger.averageCost(fixture.prisma as any, meat))).toBe(0);
  });

  it('новый приход даёт ровно свою цену, даже где был минус', async () => {
    await restart();
    await move(meat, 2000, 300, 'PURCHASE', new Date());
    await move(salt, 1000, 5, 'PURCHASE', new Date());
    expect(await costs()).toEqual({ meat: 0.15, salt: 0.005 });
    const rows = await get('/stock/balances');
    const row = rows.find((r: any) => (r.id ?? r.product?.id) === meat);
    expect(JSON.stringify(row)).toContain('0.15');
  });

  it('«последняя цена» в приходе старую не помнит', async () => {
    const last = async () => {
      const body = await get('/stock/receiving-options');
      return body.products.find((p: any) => p.id === meat).lastPrice;
    };
    expect(Number((await last()).perBase)).toBe(320);
    await restart();
    expect(await last()).toBeNull();
  });

  it('обнуление — не убыток в прибыли', async () => {
    await restart();
    await move(meat, 2000, 300, 'PURCHASE', new Date());
    const scope: any = {
      tenantId: world.tenantId, branchId: world.branchId, branchIds: [world.branchId], isCompany: false,
      tz: 'Asia/Ashgabat', dayStart: 0, branches: [{ id: world.branchId, name: 'Cafe' }],
    };
    const run = async () => JSON.parse(JSON.stringify(await fixture.app.get(ProfitService).profit(scope, 'day')));
    const text = JSON.stringify(await run());
    expect(text).not.toContain('224000');
    const find = (o: any): number[] =>
      o && typeof o === 'object'
        ? Object.entries(o).flatMap(([k, v]) => (k === 'stocktake' ? [Number(v)] : find(v)))
        : [];
    const found = find(await run());
    expect(found.length).toBeGreaterThan(0);
    expect(found.every((v) => v === 0)).toBe(true);
    // А настоящая недостача после него по-прежнему видна.
    await move(meat, -100, -15, 'COUNT_ADJ', new Date());
    expect(Math.max(...find(await run()))).toBe(15);
  });
});

import { Prisma } from '@prisma/client';
import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';
import { SyncedOrdersService } from '../src/modules/orders/synced-orders.service';
import { StockCatalogService } from '../src/modules/stock/stock-catalog.service';
import { StockLedgerService } from '../src/modules/stock/stock-ledger.service';

/// Строка техкарты действует не для всех заказов (15 дек 2026).
///
/// Пицца в зале подаётся на тарелке, а с собой и в доставке — в коробке.
/// Коробка стоит в карте, но с полки уходит только там.
describe('типы заказа у строки техкарты', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let token: string;
  let placeId: string;
  let doughId: string;
  let boxId: string;

  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    token = fixture.tokenFor(world.cashierCtx);
    placeId = (
      await fixture.prisma.storagePlace.create({
        data: { branchId: world.branchId, warehouseId: world.warehouseId, nameEn: 'Kitchen', isDefault: true },
      })
    ).id;
    const product = (nameEn: string, baseUnit: 'G' | 'PCS') =>
      fixture.prisma.stockProduct.create({
        data: { branchId: world.branchId, tenantId: world.tenantId, nameEn, baseUnit },
      });
    doughId = (await product('Dough', 'G')).id;
    boxId = (await product('Pizza box', 'PCS')).id;
    // Блюдо мира получает свою карту: здесь карта и проверяется.
    await fixture.prisma.stockRecipeLine.deleteMany({ where: { ownerKind: 'DISH', ownerId: world.dishId } });
  });

  const server = () => fixture.app.getHttpServer();
  const as = (r: request.Test) => r.set('Authorization', `Bearer ${token}`);
  const catalog = () => fixture.app.get(StockCatalogService);

  type Line = { productId: string; grossQty: number; orderTypes?: any };
  const card = (lines: Line[], ownerKind: any = 'DISH', ownerId = world.dishId) =>
    catalog().setRecipe(world.branchId, { ownerKind, ownerId, lines });

  const pizza = () =>
    card([
      { productId: doughId, grossQty: 300 },
      { productId: boxId, grossQty: 1, orderTypes: ['TAKEAWAY', 'DELIVERY'] },
    ]);

  const WHERE = {
    DINE_IN: () => ({ tableId: world.assignedTableId }),
    TAKEAWAY: () => ({}),
    DELIVERY: () => ({ deliveryAddress: 'Мир 3, дом 8' }),
    STAFF: () => ({}),
  };

  const order = async (orderType: keyof typeof WHERE, quantity = 1) =>
    (
      await as(request(server()).post('/orders'))
        .send({
          orderType,
          ...WHERE[orderType](),
          items: [{ itemType: 'DISH', dishId: world.dishId, quantity }],
        })
        .expect(201)
    ).body;

  const sell = async (orderType: keyof typeof WHERE, quantity = 1) => {
    const o = await order(orderType, quantity);
    const total = Number(o.total);
    await as(request(server()).post(`/orders/${o.id}/payments`))
      .send({ type: 'CASH', amount: total, givenAmount: total })
      .expect(201);
    // Доставку оплата не закрывает: она закрывается и списывается, когда
    // курьер её отдал и эта весть пришла с сервера.
    if (orderType === 'DELIVERY') {
      await fixture.prisma.order.update({ where: { id: o.id }, data: { orderStatus: 'DELIVERED' } });
      await fixture.app.get(SyncedOrdersService).closeIfDelivered(o.id);
    }
    expect(await fixture.prisma.order.findUniqueOrThrow({ where: { id: o.id } })).toMatchObject({
      orderStatus: 'CLOSED',
    });
    return o;
  };

  /** Что ушло с полки: продукт → сколько. */
  const gone = async () => {
    const rows = await fixture.prisma.stockMovement.findMany({
      where: { productId: { in: [doughId, boxId] }, reason: { in: ['SALE', 'SALE_RETURN'] } },
    });
    const sum = (id: string) =>
      rows.filter((r) => r.productId === id).reduce((s, r) => s - Number(r.qtyDelta), 0);
    return { dough: sum(doughId), box: sum(boxId) };
  };

  describe('списание', () => {
    it('в зале — тесто без коробки', async () => {
      await pizza();
      await sell('DINE_IN', 2);
      expect(await gone()).toEqual({ dough: 600, box: 0 });
    });

    it('в доставке — тесто и коробка', async () => {
      await pizza();
      await sell('DELIVERY', 2);
      expect(await gone()).toEqual({ dough: 600, box: 2 });
    });

    it('с собой — тесто и коробка', async () => {
      await pizza();
      await sell('TAKEAWAY');
      expect(await gone()).toEqual({ dough: 300, box: 1 });
    });

    it('персоналу — без коробки, раз её там не отметили', async () => {
      await pizza();
      await sell('STAFF');
      expect(await gone()).toEqual({ dough: 300, box: 0 });
    });

    it('строка без типов списывается всегда, как и до этого', async () => {
      // Так выглядит каждая строка, записанная до миграции или пришедшая со
      // старого бокса: в колонке NULL.
      await card([{ productId: boxId, grossQty: 1 }]);
      const [{ order_types }] = await fixture.prisma.$queryRaw<{ order_types: string[] | null }[]>`
        SELECT order_types FROM stock_recipe_lines WHERE product_id = ${boxId}::uuid`;
      expect(order_types).toBeNull();

      for (const type of ['DINE_IN', 'TAKEAWAY', 'DELIVERY', 'STAFF'] as const) await sell(type);
      expect((await gone()).box).toBe(4);
    });

    it('смотрит на тип, с которым заказ закрыт', async () => {
      await pizza();
      const o = await order('STAFF');
      await fixture.prisma.order.update({ where: { id: o.id }, data: { orderType: 'TAKEAWAY' } });
      const total = Number(o.total);
      await as(request(server()).post(`/orders/${o.id}/payments`))
        .send({ type: 'CASH', amount: total, givenAmount: total })
        .expect(201);
      expect((await gone()).box).toBe(1);
    });

    describe('оплату отменили, тип заказа сменили, оплатили снова', () => {
      const pay = async (id: string) => {
        const { total } = await fixture.prisma.order.findUniqueOrThrow({ where: { id } });
        await as(request(server()).post(`/orders/${id}/payments`))
          .send({ type: 'CASH', amount: Number(total), givenAmount: Number(total) })
          .expect(201);
      };
      const unpay = async (id: string) => {
        const p = await fixture.prisma.orderPayment.findFirstOrThrow({ where: { orderId: id, status: 'CAPTURED' } });
        await as(request(server()).post(`/payments/${p.id}/void`)).expect((r) => expect(r.status).toBeLessThan(300));
        expect((await fixture.prisma.order.findUniqueOrThrow({ where: { id } })).orderStatus).not.toBe('CLOSED');
      };
      const retype = (id: string, orderType: 'TAKEAWAY' | 'STAFF') =>
        fixture.prisma.order.update({ where: { id }, data: { orderType } });

      beforeEach(async () => {
        // Отмену оплаты делает тот, у кого есть на неё право.
        const { roleId } = world.cashierCtx;
        const permission = await fixture.prisma.permission.upsert({
          where: { name: 'payments.void' },
          update: {},
          create: { name: 'payments.void', groupName: 'payments' },
        });
        await fixture.prisma.rolePermission.createMany({
          data: [{ roleId, permissionId: permission.id }],
          skipDuplicates: true,
        });
        await pizza();
      });

      it('коробка возвращается, уходит и возвращается вслед за типом', async () => {
        const o = await order('TAKEAWAY', 2);
        await pay(o.id);
        expect(await gone()).toEqual({ dough: 600, box: 2 });
        for (const [type, box] of [['STAFF', 0], ['TAKEAWAY', 2], ['STAFF', 0]] as const) {
          await unpay(o.id);
          await retype(o.id, type);
          await pay(o.id);
          expect(await gone()).toEqual({ dough: 600, box });
        }
      });

      it('повтор закрытия ничего не добавляет', async () => {
        const o = await order('TAKEAWAY');
        await pay(o.id);
        await unpay(o.id);
        await retype(o.id, 'STAFF');
        await pay(o.id);
        expect(await fixture.app.get(StockLedgerService).deductForOrder(fixture.prisma, o.id)).toBe(0);
        expect(await gone()).toEqual({ dough: 300, box: 0 });
      });

      it('отмена возвращает только то, что ещё не вернулось', async () => {
        const o = await order('TAKEAWAY');
        await pay(o.id);
        await unpay(o.id);
        await retype(o.id, 'STAFF');
        await pay(o.id);
        await fixture.prisma.orderItem.updateMany({ where: { orderId: o.id }, data: { printedAt: null } });
        const ledger = fixture.app.get(StockLedgerService);
        await ledger.returnForOrder(fixture.prisma, o.id);
        await ledger.returnForOrder(fixture.prisma, o.id);
        expect(await gone()).toEqual({ dough: 0, box: 0 });
      });

      it('вернувшаяся коробка не удешевляет остальные', async () => {
        await fixture.prisma.stockMovement.create({
          data: {
            id: crypto.randomUUID(), branchId: world.branchId, storagePlaceId: placeId, productId: boxId,
            qtyDelta: 10, valueDelta: 15, reason: 'PURCHASE', sourceKind: 'PURCHASE_LINE',
            sourceId: crypto.randomUUID(), occurredAt: new Date(),
          },
        });
        const o = await order('TAKEAWAY', 2);
        await pay(o.id);
        await unpay(o.id);
        await retype(o.id, 'STAFF');
        await pay(o.id);
        expect(Number(await fixture.app.get(StockLedgerService).averageCost(fixture.prisma, boxId))).toBe(1.5);
      });
    });

    it('добавка живёт по тому же правилу', async () => {
      await card([{ productId: boxId, grossQty: 1, orderTypes: ['DELIVERY'] }], 'EXTRA', world.extraId);
      const withExtra = async (orderType: 'DINE_IN' | 'DELIVERY') => {
        const o = (
          await as(request(server()).post('/orders'))
            .send({
              orderType,
              ...WHERE[orderType](),
              items: [
                {
                  itemType: 'DISH',
                  dishId: world.dishId,
                  quantity: 1,
                  extraIds: [world.extraId],
                },
              ],
            })
            .expect(201)
        ).body;
        return fixture.app.get(StockLedgerService).saleDrafts(fixture.prisma, o.id);
      };
      expect(await withExtra('DINE_IN')).toHaveLength(0);
      expect((await withExtra('DELIVERY')).map((d) => d.productId)).toEqual([boxId]);
    });

    it('заготовку считает целиком: у варки нет типа заказа', async () => {
      await card([{ productId: boxId, grossQty: 2, orderTypes: ['DELIVERY'] }], 'PRODUCT', doughId);
      const act = await fixture.app.get(StockLedgerService).produce(fixture.prisma, {
        branchId: world.branchId,
        productId: doughId,
        storagePlaceId: placeId,
        batches: 1,
        outputQty: new Prisma.Decimal(1000),
      });
      expect(act.movements).toBe(2);
      const saved = await catalog().getRecipe(world.branchId, 'PRODUCT', doughId);
      expect(saved.lines[0].orderTypes).toBeNull();
    });
  });

  describe('деньги', () => {
    beforeEach(async () => {
      const buy = (productId: string, qtyDelta: number, valueDelta: number) =>
        fixture.prisma.stockMovement.create({
          data: {
            id: crypto.randomUUID(),
            branchId: world.branchId,
            storagePlaceId: placeId,
            productId,
            qtyDelta,
            valueDelta,
            reason: 'PURCHASE',
            sourceKind: 'PURCHASE_LINE',
            sourceId: crypto.randomUUID(),
            occurredAt: new Date(),
          },
        });
      await buy(doughId, 1000, 20); // 300 г — 6
      await buy(boxId, 10, 15); // коробка — 1,5
      await pizza();
    });

    it('себестоимость карты — самая дорогая, рядом — по каждому типу', async () => {
      const r = await catalog().getRecipe(world.branchId, 'DISH', world.dishId);
      expect(Number(r.cost)).toBe(7.5);
      expect(Object.fromEntries(Object.entries(r.costByOrderType).map(([k, v]) => [k, Number(v)]))).toEqual({
        DINE_IN: 6,
        TAKEAWAY: 7.5,
        DELIVERY: 7.5,
        STAFF: 6,
      });
    });

    it('заказ «по закупочной» платит за коробку, только если она ушла', async () => {
      const ledger = fixture.app.get(StockLedgerService);
      const cost = async (type: keyof typeof WHERE) =>
        Number((await ledger.orderCost(fixture.prisma, (await order(type)).id)).cost);
      expect(await cost('DINE_IN')).toBe(6);
      expect(await cost('DELIVERY')).toBe(7.5);
    });
  });

  describe('сохранение', () => {
    const types = async () => {
      const r = await catalog().getRecipe(world.branchId, 'DISH', world.dishId);
      return r.lines.find((l) => l.productId === boxId)!.orderTypes;
    };

    it('касса, которая о типах не знает, их не стирает', async () => {
      await pizza();
      await card([
        { productId: doughId, grossQty: 350 },
        { productId: boxId, grossQty: 2 },
      ]);
      expect(await types()).toEqual(['TAKEAWAY', 'DELIVERY']);
    });

    it('null и все четыре — одно и то же: для всех', async () => {
      await pizza();
      await card([{ productId: boxId, grossQty: 1, orderTypes: null }]);
      expect(await types()).toBeNull();
      await card([{ productId: boxId, grossQty: 1, orderTypes: ['STAFF', 'DELIVERY', 'TAKEAWAY', 'DINE_IN'] }]);
      expect(await types()).toBeNull();
    });

    it('через API: принимает список, отказывает пустому и незнакомому', async () => {
      const { roleId } = world.cashierCtx;
      const permission = await fixture.prisma.permission.upsert({
        where: { name: 'stock.manage' },
        update: {},
        create: { name: 'stock.manage', groupName: 'stock' },
      });
      await fixture.prisma.rolePermission.createMany({
        data: [{ roleId, permissionId: permission.id }],
        skipDuplicates: true,
      });
      const post = (orderTypes: unknown) =>
        request(server())
          .post('/stock/recipes')
          .set('Authorization', `Bearer ${token}`)
          .send({
            ownerKind: 'DISH',
            ownerId: world.dishId,
            lines: [{ productId: boxId, grossQty: 1, orderTypes }],
          });
      const ok = await post(['DELIVERY']).expect(201);
      expect(ok.body.lines[0].orderTypes).toEqual(['DELIVERY']);
      await post([]).expect(400);
      await post(['ZOO']).expect(400);
    });
  });

  it('повар видит коробку на доставке и не видит в зале', async () => {
    await pizza();
    const seen = async (type: keyof typeof WHERE) => {
      const o = await order(type);
      const res = await request(server()).get(`/public/kitchen/items/${o.items[0].id}/tech-card`).expect(200);
      return res.body.lines.map((l: { productId: string }) => l.productId).sort();
    };
    expect(await seen('DINE_IN')).toEqual([doughId]);
    expect(await seen('DELIVERY')).toEqual([doughId, boxId].sort());
  });

  describe('стоп-лист по складу', () => {
    beforeAll(() => { process.env.STOCK_AUTO_STOPLIST = 'on'; });
    afterAll(() => { delete process.env.STOCK_AUTO_STOPLIST; });

    const available = async () => {
      const res = await as(request(server()).get('/menu/catalog')).expect(200);
      return res.body.categories.flatMap((c: any) => c.dishes ?? []).find((d: any) => d.id === world.dishId)
        .isAvailable;
    };
    const buy = (productId: string, qtyDelta: number) =>
      fixture.prisma.stockMovement.create({
        data: {
          id: crypto.randomUUID(),
          branchId: world.branchId,
          storagePlaceId: placeId,
          productId,
          qtyDelta,
          valueDelta: 1,
          reason: 'PURCHASE',
          sourceKind: 'PURCHASE_LINE',
          sourceId: crypto.randomUUID(),
          occurredAt: new Date(),
        },
      });

    it('кончились коробки — пиццу ещё подают в зале', async () => {
      await buy(doughId, 1000);
      await pizza();
      expect(await available()).toBe(true);
    });

    it('кончилось тесто — пиццы нет ни для кого', async () => {
      await buy(boxId, 10);
      await pizza();
      expect(await available()).toBe(false);
    });
  });
});

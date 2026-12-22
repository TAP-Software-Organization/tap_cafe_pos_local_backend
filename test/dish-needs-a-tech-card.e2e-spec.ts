import { randomUUID } from 'node:crypto';

import request from 'supertest';
import { AppFixture } from './app-fixture';
import { buildWorld, TestWorld } from './seed-fixture';

/**
 * Every dish has a tech card, and now the system makes sure of it.
 *
 * The principle was already written down — `StockAvailabilityService` says
 * «in our system every dish has one» — but nothing enforced it, so a dish
 * could be added that sells without ever being deducted. The shelf then
 * drifts from the day that dish is created and nobody finds out until a
 * stocktake.
 *
 * The rule is on creation only. The dishes a cafe already has keep working:
 * refusing to sell what nobody described would close a whole menu on the day
 * stock is switched on, which card #111 already decided against.
 */
describe('a dish may not be created without a tech card', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  /// This spec makes dishes, and a dish needs a tech card pointing at a
  /// product of its own branch.
  let ingredientId: string;
  let token: string;

  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    ingredientId = await fixture.anIngredient(world.cashierCtx);
    token = fixture.tokenFor(world.cashierCtx);
    // Правило техкарт — про филиал, который ведёт склад. С миграции
    // `stock_is_optional` и служба, и триггер базы сперва спрашивают
    // `branches.stock_enabled`, а он по умолчанию выключен: филиалу, который
    // учёта не просил, блюдо без карты разрешено. Весь набор ниже — про
    // филиал, который склад ведёт; про второй — отдельный describe в конце.
    await fixture.prisma.branch.update({
      where: { id: world.branchId },
      data: { stockEnabled: true },
    });
  });

  const create = (body: Record<string, unknown>) =>
    request(fixture.app.getHttpServer())
      .post('/menu/dishes')
      .set('Authorization', `Bearer ${token}`)
      .send({
        nameEn: 'Plov',
        price: 50,
        categoryIds: [world.categoryId],
        kitchenStationId: world.stationId,
        ...body,
      });

  it('refuses a dish with no card at all', async () => {
    await create({}).expect(400);
    expect(await fixture.prisma.dish.count({ where: { nameEn: 'Plov' } })).toBe(0);
  });

  it('refuses an empty card', async () => {
    await create({ recipe: [] }).expect(400);
  });

  it('writes the card with the dish', async () => {
    const res = await create({
      recipe: [{ productId: ingredientId, grossQty: 250 }],
    }).expect(201);

    const lines = await fixture.prisma.stockRecipeLine.findMany({
      where: { ownerKind: 'DISH', ownerId: res.body.id },
    });
    expect(lines).toHaveLength(1);
    expect(lines[0].productId).toBe(ingredientId);
    expect(Number(lines[0].grossQty)).toBe(250);
  });

  it('refuses a card pointing at somebody else’s ingredient', async () => {
    // Another cafe's shelf, made here rather than by building a second world:
    // what matters is only that the product belongs to a different branch.
    const elsewhere = await fixture.prisma.branch.create({
      data: { tenantId: world.tenantId, name: 'Down the road', address: 'x' },
    });
    const theirs = await fixture.prisma.stockProduct.create({
      data: { branchId: elsewhere.id, tenantId: world.tenantId, nameEn: 'Rice', baseUnit: 'G' },
    });

    await create({ recipe: [{ productId: theirs.id, grossQty: 100 }] }).expect(400);
  });

  it('refuses the same ingredient twice', async () => {
    await create({
      recipe: [
        { productId: ingredientId, grossQty: 100 },
        { productId: ingredientId, grossQty: 50 },
      ],
    }).expect(400);
  });

  it('leaves no dish behind when the card is refused', async () => {
    // The dish and its card are written in one transaction, so a card the
    // branch cannot have must not leave a dish nobody asked for.
    const before = await fixture.prisma.dish.count();

    await create({
      recipe: [{ productId: world.categoryId, grossQty: 100 }],
    }).expect(400);

    expect(await fixture.prisma.dish.count()).toBe(before);
  });

  it('refuses one written straight to the table, past every endpoint', async () => {
    // The DTO is the message; this is the floor. A script, a forgotten route
    // or a psql session on a bad night all end up here.
    await expect(
      fixture.prisma.dish.create({
        data: {
          branchId: world.branchId,
          nameEn: 'Back door',
          price: 10,
          kitchenStationId: world.stationId,
        },
      }),
    ).rejects.toThrow(/tech card/);
  });

  it('takes one written straight to the table when its card is in the same transaction', async () => {
    // The check is deferred, so a writer may put the dish down first and say
    // what it takes off the shelf afterwards — which is the order any sane
    // service writes them in.
    const id = randomUUID();
    await fixture.prisma.$transaction([
      fixture.prisma.dish.create({
        data: {
          id,
          branchId: world.branchId,
          nameEn: 'Front door',
          price: 10,
          kitchenStationId: world.stationId,
        },
      }),
      fixture.prisma.stockRecipeLine.create({
        data: {
          branchId: world.branchId,
          ownerKind: 'DISH',
          ownerId: id,
          productId: ingredientId,
          grossQty: 50,
        },
      }),
    ]);

    expect(await fixture.prisma.dish.findUnique({ where: { id } })).not.toBeNull();
  });

  it('lets the dishes a cafe already has keep living without one', async () => {
    // The way the 284 dishes of a real cafe got there before this rule
    // existed — or the way one still arrives from a box that has not been
    // updated yet. Replication is the one door the rule leaves open, and
    // `sync.origin` is what holds it open, so this is also the test that it
    // is open: the trigger would otherwise refuse this row.
    const old = { id: randomUUID() };
    await fixture.prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SELECT set_config('sync.origin', 'an-older-box', true)`);
      await tx.dish.create({
        data: {
          id: old.id,
          branchId: world.branchId,
          nameEn: 'Old dish',
          nameRu: 'Старое блюдо',
          nameTm: 'Köne tagam',
          price: 10,
          kitchenStationId: world.stationId,
        },
      });
    });

    await request(fixture.app.getHttpServer())
      .patch(`/menu/dishes/${old.id}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ price: 12 })
      .expect(200);
  });

  /// A dish the rule let through has to be findable afterwards.
  ///
  /// Replication is the door the rule leaves open on purpose, and a cafe
  /// whose menu predates the rule walks through it by simply already
  /// existing. Either way the dish sells and deducts nothing, so the list
  /// the till draws its menu from has to say which ones those are — an
  /// undeducted dish nobody can see is the drift the rule was written
  /// against, just slower.
  describe('and the list says which ones have none', () => {
    /// How a dish with no card gets here at all: written as a peer's change,
    /// which is where the trigger deliberately stays silent.
    const asAnOlderBox = async (nameEn: string) => {
      const id = randomUUID();
      await fixture.prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SELECT set_config('sync.origin', 'an-older-box', true)`);
        await tx.dish.create({
          data: {
            id,
            branchId: world.branchId,
            nameEn,
            price: 10,
            kitchenStationId: world.stationId,
          },
        });
      });
      return id;
    };

    const list = () =>
      request(fixture.app.getHttpServer())
        .get('/menu/dishes')
        .set('Authorization', `Bearer ${token}`);

    it('tells the carded from the bare', async () => {
      const carded = await create({
        recipe: [{ productId: ingredientId, grossQty: 250 }],
      }).expect(201);
      const bare = await asAnOlderBox('Undescribed');

      const res = await list().expect(200);
      const flags = new Map<string, boolean>(
        res.body.map((d: { id: string; hasTechCard: boolean }) => [d.id, d.hasTechCard]),
      );

      expect(flags.get(carded.body.id)).toBe(true);
      expect(flags.get(bare)).toBe(false);
    });

    it('says it of the dish it just created, without being asked again', async () => {
      const res = await create({
        recipe: [{ productId: ingredientId, grossQty: 250 }],
      }).expect(201);

      expect(res.body.hasTechCard).toBe(true);
    });

    it('stops saying it the moment a card is written', async () => {
      const bare = await asAnOlderBox('Undescribed');

      await request(fixture.app.getHttpServer())
        .post('/stock/recipes')
        .set('Authorization', `Bearer ${token}`)
        .send({
          ownerKind: 'DISH',
          ownerId: bare,
          lines: [{ productId: ingredientId, grossQty: 120 }],
        })
        .expect(201);

      const res = await list().expect(200);
      const row = res.body.find((d: { id: string }) => d.id === bare);
      expect(row.hasTechCard).toBe(true);
    });

    it('answers for one dish too, not only for the list', async () => {
      const bare = await asAnOlderBox('Undescribed');

      const res = await request(fixture.app.getHttpServer())
        .patch(`/menu/dishes/${bare}`)
        .set('Authorization', `Bearer ${token}`)
        .send({ price: 12 })
        .expect(200);

      expect(res.body.hasTechCard).toBe(false);
    });
  });

  /// Филиал, который склада не ведёт.
  ///
  /// Требовать у него техкарту значило не пускать кафе завести блюдо ради
  /// учёта, которого оно не просило: полка у такого филиала пуста, и писать
  /// карту не из чего. Поэтому правило смолкает целиком — и в службе, и в
  /// триггере базы.
  describe('а филиал без склада заводит блюдо и без карты', () => {
    beforeEach(() =>
      fixture.prisma.branch.update({
        where: { id: world.branchId },
        data: { stockEnabled: false },
      }),
    );

    it('через ручку меню', async () => {
      const res = await create({}).expect(201);

      expect(
        await fixture.prisma.stockRecipeLine.count({
          where: { ownerKind: 'DISH', ownerId: res.body.id },
        }),
      ).toBe(0);
    });

    it('и прямо в таблицу: триггер тоже молчит', async () => {
      const id = randomUUID();

      await fixture.prisma.dish.create({
        data: {
          id,
          branchId: world.branchId,
          nameEn: 'No shelf here',
          price: 10,
          kitchenStationId: world.stationId,
        },
      });

      expect(await fixture.prisma.dish.findUnique({ where: { id } })).not.toBeNull();
    });

    it('а когда склад включат обратно, правило снова действует', async () => {
      // Выключение склада не стирает ни карт, ни правила: включённый обратно
      // филиал снова требует карту у нового блюда.
      await fixture.prisma.branch.update({
        where: { id: world.branchId },
        data: { stockEnabled: true },
      });

      await create({}).expect(400);
    });
  });
});

/**
 * Дополнение списывает со склада ровно так же, как блюдо.
 *
 * Шот сиропа, кусок сыра, вторая котлета: за каждым стоят продукты. Созданное
 * без карты продаётся и не списывается никогда — полка расходится с того дня,
 * как дополнение завели, и узнают об этом на инвентаризации (Расул, 21 дек
 * 2026).
 */
describe('дополнение тоже не создать без техкарты', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let ingredientId: string;
  let token: string;

  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    ingredientId = await fixture.anIngredient(world.cashierCtx);
    token = fixture.tokenFor(world.cashierCtx);
    await fixture.prisma.branch.update({
      where: { id: world.branchId },
      data: { stockEnabled: true },
    });
  });

  const create = (body: Record<string, unknown>) =>
    request(fixture.app.getHttpServer())
      .post('/menu/extras')
      .set('Authorization', `Bearer ${token}`)
      .send({ nameEn: 'Extra cheese', priceDelta: 5, ...body });

  it('без карты — отказ, и дополнения не остаётся', async () => {
    await create({}).expect(400);

    expect(
      await fixture.prisma.extra.count({
        where: { branchId: world.branchId, nameEn: 'Extra cheese' },
      }),
    ).toBe(0);
  });

  it('пустая карта — тот же отказ', async () => {
    await create({ recipe: [] }).expect(400);
  });

  it('с картой создаётся, и карта записана на него', async () => {
    const res = await create({
      recipe: [{ productId: ingredientId, grossQty: 20 }],
    }).expect(201);

    const lines = await fixture.prisma.stockRecipeLine.findMany({
      where: { ownerKind: 'EXTRA', ownerId: res.body.id },
    });
    expect(lines).toHaveLength(1);
    expect(Number(lines[0].grossQty)).toBe(20);
  });

  it('продукт, которого у филиала нет, не принимается', async () => {
    await create({
      recipe: [{ productId: randomUUID(), grossQty: 10 }],
    }).expect(400);

    expect(
      await fixture.prisma.extra.count({
        where: { branchId: world.branchId, nameEn: 'Extra cheese' },
      }),
    ).toBe(0);
  });

  it('филиал без склада заводит дополнение и без карты', async () => {
    await fixture.prisma.branch.update({
      where: { id: world.branchId },
      data: { stockEnabled: false },
    });

    await create({}).expect(201);
  });
});

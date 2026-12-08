import request from 'supertest';

import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// Во скольких блюдах стоит ингредиент.
///
/// Справочник на складе филиала — это сотни позиций, и до сих пор он молчал
/// о главном: кладут эту позицию хоть куда-нибудь или она лежит зря. Узнать
/// это можно было, только открыв техкарты подряд, и ровно поэтому никто не
/// узнавал.
///
/// Считать надо осторожнее, чем кажется. Блюдо удаляется мягко, а строки его
/// карты остаются — посчитать их значит обещать повару блюдо, которого в
/// меню уже нет. И размер порции — это карта того же блюда, а не второе
/// блюдо: «большая» и «маленькая» в счёте должны слиться в одну.
describe('where a stock product is used', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let token: string;

  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    token = fixture.tokenFor(world.cashierCtx);
  });

  const server = () => fixture.app.getHttpServer();
  const as = (r: request.Test) => r.set('Authorization', `Bearer ${token}`);

  const counts = async () => {
    const res = await as(request(server()).get('/stock/products')).expect(200);
    const row = res.body.find((p: { id: string }) => p.id === world.productId);
    return row.usedIn as { dishes: number; extras: number; combos: number; products: number };
  };

  const line = (ownerKind: string, ownerId: string, grossQty = 5) =>
    fixture.prisma.stockRecipeLine.create({
      data: { branchId: world.branchId, ownerKind: ownerKind as never, ownerId, productId: world.productId, grossQty },
    });

  it('counts the dishes whose card takes it', async () => {
    // Мир заводит два блюда, и карта каждого берёт эту позицию.
    expect(await counts()).toEqual({ dishes: 2, extras: 0, combos: 0, products: 0 });
  });

  it('forgets a dish that was deleted', async () => {
    await fixture.prisma.dish.update({
      where: { id: world.altDishId },
      data: { deletedAt: new Date() },
    });
    expect((await counts()).dishes).toBe(1);
  });

  it('counts a size as its own dish, not a second one', async () => {
    const large = await fixture.prisma.dishVariant.create({
      data: { dishId: world.dishId, nameEn: 'Large', priceDelta: 10 },
    });
    await line('DISH_SIZE', large.id, 9);

    // Блюдо и его большая порция — одно блюдо.
    expect((await counts()).dishes).toBe(2);
  });

  it('keeps extras, combos and batches apart from dishes', async () => {
    const option = await fixture.prisma.comboSlotOption.findFirstOrThrow({
      where: { comboSlotId: world.comboSlotId },
    });
    const batch = await fixture.prisma.stockProduct.create({
      data: { branchId: world.branchId, tenantId: world.tenantId, nameEn: 'Broth', baseUnit: 'ML' },
    });
    await line('EXTRA', world.extraId);
    await line('COMBO_OPTION', option.id);
    await line('PRODUCT', batch.id);

    expect(await counts()).toEqual({ dishes: 2, extras: 1, combos: 1, products: 1 });
  });

  it('names them, and says which size', async () => {
    const large = await fixture.prisma.dishVariant.create({
      data: { dishId: world.dishId, nameEn: 'Large', nameRu: 'Большая', priceDelta: 10 },
    });
    await line('DISH_SIZE', large.id, 9);

    const res = await as(
      request(server()).get(`/stock/products/${world.productId}/usage`),
    ).expect(200);

    const uses = res.body.uses as { ownerKind: string; ownerId: string; note: string | null }[];
    expect(uses).toHaveLength(3);
    const size = uses.find((u) => u.ownerKind === 'DISH_SIZE');
    // Имя — блюда, подпись — размера: иначе две строки одного блюда
    // выглядели бы повтором.
    expect(size?.note).toBe('Большая');
    expect(size?.ownerId).toBe(large.id);
  });

  it('refuses a product from another branch', async () => {
    const other = await fixture.prisma.branch.findFirstOrThrow({
      where: { id: { not: world.branchId } },
    }).catch(() => null);
    if (!other) return;
    const stranger = await fixture.prisma.stockProduct.create({
      data: { branchId: other.id, tenantId: world.tenantId, nameEn: 'Not ours', baseUnit: 'G' },
    });
    await as(request(server()).get(`/stock/products/${stranger.id}/usage`)).expect(404);
  });
});

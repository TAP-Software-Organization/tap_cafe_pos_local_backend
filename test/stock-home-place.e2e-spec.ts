import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// Дом позиции — место хранения, за которым она закреплена (Кристал, 7 дек 2026).
///
/// Место хранения до сих пор принадлежало операции: приход пришёл на кухню,
/// списание ушло с бара. Поэтому на вопрос «где стоит виски» ответить было
/// нечем — пока по нему не прошла хотя бы одна операция. Дом отвечает на него
/// сразу: кафе раскладывает справочник так же, как разложен сам склад.
///
/// Дом ничего не решает в учёте: остатки по-прежнему считаются по движениям,
/// и приход на другое место не запрещён и не переписывает дом.
describe('the place a product is kept in', () => {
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

  const api = () => request(fixture.app.getHttpServer());
  const auth = (r: request.Test) => r.set('Authorization', `Bearer ${token}`);

  const makeProduct = async (nameEn: string, storagePlaceId?: string | null) => {
    const res = await auth(api().post('/stock/products')).send({
      nameEn,
      baseUnit: 'ML',
      ...(storagePlaceId === undefined ? {} : { storagePlaceId }),
    });
    expect(res.status).toBe(201);
    return res.body.id as string;
  };

  it('leaves a product nobody placed without a home — a null, not a guess', async () => {
    // Своего места у соли может и не быть, и выбирать его за кафе нельзя:
    // на экране она ждёт под «Без места», и это ответ, а не ошибка.
    const id = await makeProduct('Соль');

    const product = await fixture.prisma.stockProduct.findUniqueOrThrow({ where: { id } });
    expect(product.storagePlaceId).toBeNull();
  });

  it('pins a product to a place of its own branch', async () => {
    const id = await makeProduct('Чивас 12', world.storagePlaceId);

    const product = await fixture.prisma.stockProduct.findUniqueOrThrow({ where: { id } });
    expect(product.storagePlaceId).toBe(world.storagePlaceId);
  });

  it('refuses a place that belongs to another branch', async () => {
    // Чужое место в своём справочнике — это чужой склад, который видно на кассе.
    const other = await fixture.prisma.branch.create({
      data: { tenantId: world.tenantId, name: 'Crystal', slug: `crystal-${Date.now()}` },
    });
    const warehouse = await fixture.prisma.warehouse.create({
      data: { branchId: other.id, tenantId: world.tenantId, nameEn: 'Чужой склад' },
    });
    const foreign = await fixture.prisma.storagePlace.create({
      data: {
        branchId: other.id,
        warehouseId: warehouse.id,
        nameEn: 'Чужой бар',
      },
    });

    const res = await auth(api().post('/stock/products')).send({
      nameEn: 'Чивас 12',
      baseUnit: 'ML',
      storagePlaceId: foreign.id,
    });

    expect(res.status).toBe(404);
  });

  it('keeps the home when a till that knows nothing about places saves the card', async () => {
    // Касса до 1.6.14 шлёт карточку целиком, и поля места в ней нет. Если бы
    // «не передал» значило «убери», одна правка названия на старой кассе
    // разложила бы весь склад обратно в кучу.
    const id = await makeProduct('Чивас 12', world.storagePlaceId);

    const res = await auth(api().patch(`/stock/products/${id}`)).send({
      nameEn: 'Чивас 12 лет',
      baseUnit: 'ML',
    });

    expect(res.status).toBe(200);
    const product = await fixture.prisma.stockProduct.findUniqueOrThrow({ where: { id } });
    expect(product.nameEn).toBe('Чивас 12 лет');
    expect(product.storagePlaceId).toBe(world.storagePlaceId);
  });

  it('clears the home when the till sends null', async () => {
    const id = await makeProduct('Чивас 12', world.storagePlaceId);

    const res = await auth(api().patch(`/stock/products/${id}`)).send({
      nameEn: 'Чивас 12',
      baseUnit: 'ML',
      storagePlaceId: null,
    });

    expect(res.status).toBe(200);
    const product = await fixture.prisma.stockProduct.findUniqueOrThrow({ where: { id } });
    expect(product.storagePlaceId).toBeNull();
  });

  it('gives the till the home with the catalogue, so the shelf can be split by it', async () => {
    await makeProduct('Чивас 12', world.storagePlaceId);
    await makeProduct('Соль');

    const res = await auth(api().get('/stock/products'));

    expect(res.status).toBe(200);
    const homes = Object.fromEntries(
      res.body.map((p: { nameEn: string; storagePlaceId: string | null }) => [
        p.nameEn,
        p.storagePlaceId,
      ]),
    );
    expect(homes['Чивас 12']).toBe(world.storagePlaceId);
    expect(homes['Соль']).toBeNull();
  });

  it('does not touch the ledger: receiving onto another place still counts', async () => {
    // Дом — это только раскладка справочника. Остаток считается по движениям,
    // и приход на кухню виски, закреплённого за баром, — обычная работа кафе,
    // а не ошибка, которую надо запретить.
    const id = await makeProduct('Чивас 12', world.storagePlaceId);

    const res = await auth(api().post('/stock/receive')).send({
      lines: [{ productId: id, quantity: 700, unitPrice: 100 }],
    });

    expect(res.status).toBe(201);
    const product = await fixture.prisma.stockProduct.findUniqueOrThrow({ where: { id } });
    expect(product.storagePlaceId).toBe(world.storagePlaceId);
  });
});

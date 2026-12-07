import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// Группы справочника (Байхан, 7 дек 2026).
///
/// Номенклатура кафе приходит деревом — «Бар / Алкоголь / Виски», — а
/// справочник был плоским списком. Здесь проверяется не то, что группа
/// заводится, а три места, где её легко потерять: позиция без группы, чужая
/// группа и экран, который про группы не знает и шлёт карточку целиком.
describe('the groups the catalogue is sorted into', () => {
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

  const makeCategory = async (nameEn: string, sortOrder?: number) => {
    const res = await auth(api().post('/stock/categories')).send({ nameEn, nameRu: nameEn, sortOrder });
    expect(res.status).toBe(201);
    return res.body.id as string;
  };

  const makeProduct = async (nameEn: string, categoryId?: string | null) => {
    const res = await auth(api().post('/stock/products')).send({
      nameEn,
      baseUnit: 'ML',
      ...(categoryId === undefined ? {} : { categoryId }),
    });
    expect(res.status).toBe(201);
    return res.body.id as string;
  };

  it('keeps the groups in the order the cafe put them in, not the alphabet', async () => {
    await makeCategory('Виски', 2);
    await makeCategory('Алкоголь', 1);

    const res = await auth(api().get('/stock/categories'));

    expect(res.status).toBe(200);
    expect(res.body.map((c: { nameEn: string }) => c.nameEn)).toEqual(['Алкоголь', 'Виски']);
  });

  it('leaves a product with no group in «Остальные» — a null, never a row of its own', async () => {
    const id = await makeProduct('Соль');

    const product = await fixture.prisma.stockProduct.findUniqueOrThrow({ where: { id } });
    expect(product.categoryId).toBeNull();
    expect(await fixture.prisma.stockCategory.count()).toBe(0);
  });

  it('puts a product into a group of its own branch', async () => {
    const whisky = await makeCategory('Виски');

    const id = await makeProduct('Чивас 12', whisky);

    const product = await fixture.prisma.stockProduct.findUniqueOrThrow({ where: { id } });
    expect(product.categoryId).toBe(whisky);
  });

  it('refuses a group that belongs to another branch', async () => {
    // Чужая группа в своём списке — это чужой склад, который видно на кассе.
    const other = await fixture.prisma.branch.create({
      data: { tenantId: world.tenantId, name: 'Crystal', slug: `crystal-${Date.now()}` },
    });
    const foreign = await fixture.prisma.stockCategory.create({
      data: { branchId: other.id, tenantId: world.tenantId, nameEn: 'Чужая' },
    });

    const res = await auth(api().post('/stock/products')).send({
      nameEn: 'Чивас 12',
      baseUnit: 'ML',
      categoryId: foreign.id,
    });

    expect(res.status).toBe(404);
  });

  it('keeps the group when a screen that knows nothing about groups saves the card', async () => {
    // Старая касса шлёт карточку целиком и поля категории в ней нет. Если бы
    // «не передал» значило «убери», склад раскладывался бы обратно в кучу при
    // каждой правке названия.
    const whisky = await makeCategory('Виски');
    const id = await makeProduct('Чивас 12', whisky);

    const res = await auth(api().patch(`/stock/products/${id}`)).send({
      nameEn: 'Чивас 12 лет',
      baseUnit: 'ML',
    });

    expect(res.status).toBe(200);
    const product = await fixture.prisma.stockProduct.findUniqueOrThrow({ where: { id } });
    expect(product.nameEn).toBe('Чивас 12 лет');
    expect(product.categoryId).toBe(whisky);
  });

  it('clears the group when the screen sends null', async () => {
    const whisky = await makeCategory('Виски');
    const id = await makeProduct('Чивас 12', whisky);

    const res = await auth(api().patch(`/stock/products/${id}`)).send({
      nameEn: 'Чивас 12',
      baseUnit: 'ML',
      categoryId: null,
    });

    expect(res.status).toBe(200);
    const product = await fixture.prisma.stockProduct.findUniqueOrThrow({ where: { id } });
    expect(product.categoryId).toBeNull();
  });

  it('retires a group without touching the products in it', async () => {
    // Выключенная группа — это «пока не показывай», а не «разложи заново»:
    // включили обратно, и семьсот позиций вернулись в неё все разом.
    const whisky = await makeCategory('Виски');
    const id = await makeProduct('Чивас 12', whisky);

    const res = await auth(api().delete(`/stock/categories/${whisky}`));

    expect(res.status).toBe(200);
    const listed = await auth(api().get('/stock/categories'));
    expect(listed.body).toHaveLength(0);
    const product = await fixture.prisma.stockProduct.findUniqueOrThrow({ where: { id } });
    expect(product.categoryId).toBe(whisky);
  });
});

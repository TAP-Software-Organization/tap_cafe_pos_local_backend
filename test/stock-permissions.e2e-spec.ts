import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// Three keys to the store room (card #134).
///
/// Until this card everything about stock answered to `menu.manage`: whoever
/// could edit the menu could also take the delivery, throw a crate away and
/// rename an ingredient, and whoever could not do any of that could not even
/// look at the shelf. The three below are the three jobs a cafe actually has
/// — look, move, keep the catalogue — and this is where they are shown to be
/// three and not one.
describe('who may do what to the store room', () => {
  const fixture = new AppFixture();
  let world: TestWorld;

  let looker: string;
  let mover: string;
  let keeper: string;
  let storeId: string;
  let kitchenId: string;

  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());

  /** A user whose role holds exactly these permissions, and their token. */
  async function userWith(name: string, permissionNames: string[]): Promise<string> {
    const role = await fixture.prisma.role.create({ data: { name, scope: 'BRANCH' } });
    for (const permissionName of permissionNames) {
      const permission = await fixture.prisma.permission.upsert({
        where: { name: permissionName },
        update: {},
        create: { name: permissionName, groupName: permissionName.split('.')[0] },
      });
      await fixture.prisma.rolePermission.create({
        data: { roleId: role.id, permissionId: permission.id },
      });
    }
    const user = await fixture.prisma.user.create({
      data: {
        tenantId: world.tenantId,
        username: name,
        phone: `+9939${Math.floor(Math.random() * 10_000_000)}`,
      },
    });
    await fixture.prisma.userRole.create({
      data: { userId: user.id, roleId: role.id, branchId: world.branchId },
    });
    return fixture.tokenFor({
      userId: user.id,
      tenantId: world.tenantId,
      branchId: world.branchId,
      roleId: role.id,
    });
  }

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);

    looker = await userWith('STOCK_LOOKER', ['stock.view']);
    mover = await userWith('STOCK_MOVER', ['stock.view', 'stock.move']);
    keeper = await userWith('STOCK_KEEPER', ['stock.view', 'stock.move', 'stock.manage']);

    storeId = (
      await fixture.prisma.storagePlace.create({
        data: { branchId: world.branchId, warehouseId: world.warehouseId, nameEn: 'Store room', isDefault: true },
      })
    ).id;
    kitchenId = (
      await fixture.prisma.storagePlace.create({
        data: { branchId: world.branchId, warehouseId: world.warehouseId, nameEn: 'Kitchen' },
      })
    ).id;
  });

  const server = () => fixture.app.getHttpServer();
  const as = (r: request.Test, token: string) => r.set('Authorization', `Bearer ${token}`);

  const newProduct = {
    nameEn: 'Lamb',
    nameRu: 'Баранина',
    baseUnit: 'G',
    minQty: 2000,
  };

  it('stock.view reads the shelf and the catalogue', async () => {
    const balances = await as(request(server()).get('/stock/balances'), looker);
    expect(balances.status).toBe(200);

    const products = await as(request(server()).get('/stock/products'), looker);
    expect(products.status).toBe(200);
    expect(Array.isArray(products.body)).toBe(true);
  });

  it('stock.view moves nothing and names nothing', async () => {
    const product = await fixture.prisma.stockProduct.create({
      data: { branchId: world.branchId, tenantId: world.tenantId, nameEn: 'Rice', baseUnit: 'G' },
    });

    const transfer = await as(request(server()).post('/stock/transfer'), looker).send({
      productId: product.id,
      quantity: 1,
      fromPlaceId: storeId,
      toPlaceId: kitchenId,
    });
    expect(transfer.status).toBe(403);

    const created = await as(request(server()).post('/stock/products'), looker).send(newProduct);
    expect(created.status).toBe(403);
  });

  it('stock.move carries goods but does not name new ones', async () => {
    const product = await fixture.prisma.stockProduct.create({
      data: { branchId: world.branchId, tenantId: world.tenantId, nameEn: 'Rice', baseUnit: 'G' },
    });
    await as(request(server()).post('/stock/receive'), mover)
      .send({
        storagePlaceId: storeId,
        lines: [{ productId: product.id, quantity: 1000, unitPrice: 0.02 }],
      })
      .expect(201);

    const transfer = await as(request(server()).post('/stock/transfer'), mover).send({
      productId: product.id,
      quantity: 500,
      fromPlaceId: storeId,
      toPlaceId: kitchenId,
    });
    expect(transfer.status).toBe(201);

    const created = await as(request(server()).post('/stock/products'), mover).send(newProduct);
    expect(created.status).toBe(403);
  });

  it('stock.manage names a new ingredient, and it belongs to this branch', async () => {
    const created = await as(request(server()).post('/stock/products'), keeper).send(newProduct);
    expect(created.status).toBe(201);
    expect(created.body.nameRu).toBe('Баранина');

    // The row carries the branch and the tenant, which is what lets it reach
    // the cloud at all: sync resolves a row's branch from the row itself, and
    // one with no branch is refused on push.
    const row = await fixture.prisma.stockProduct.findUnique({ where: { id: created.body.id } });
    expect(row?.branchId).toBe(world.branchId);
    expect(row?.tenantId).toBe(world.tenantId);

    const products = await as(request(server()).get('/stock/products'), looker);
    expect(products.body.map((p: { nameEn: string }) => p.nameEn)).toContain('Lamb');
  });

  it('a tech card written on the till makes a semi-finished good of its owner', async () => {
    const broth = await as(request(server()).post('/stock/products'), keeper)
      .send({ nameEn: 'Broth', baseUnit: 'ML', plannedYield: 10000 })
      .expect(201);
    const bones = await as(request(server()).post('/stock/products'), keeper)
      .send({ nameEn: 'Bones', baseUnit: 'G' })
      .expect(201);

    const saved = await as(request(server()).post('/stock/recipes'), keeper).send({
      ownerKind: 'PRODUCT',
      ownerId: broth.body.id,
      lines: [{ productId: bones.body.id, grossQty: 3000 }],
    });
    expect(saved.status).toBe(201);

    const products = await as(request(server()).get('/stock/products'), looker);
    const row = products.body.find((p: { id: string }) => p.id === broth.body.id);
    // The difference between an ingredient and a batch is the recipe, not a
    // flag somebody has to remember to set.
    expect(row.isSemiFinished).toBe(true);
  });

  it('a recipe that would contain itself is refused where a person can still fix it', async () => {
    const broth = await as(request(server()).post('/stock/products'), keeper)
      .send({ nameEn: 'Broth', baseUnit: 'ML' })
      .expect(201);

    const saved = await as(request(server()).post('/stock/recipes'), keeper).send({
      ownerKind: 'PRODUCT',
      ownerId: broth.body.id,
      lines: [{ productId: broth.body.id, grossQty: 1 }],
    });
    expect(saved.status).toBe(400);
  });

  it('stock.manage keeps the two short lists the store room leans on', async () => {
    // Who delivers and where it is kept: the till writes both now, and the
    // receiving sheet is the thing that reads them back.
    const supplier = await as(request(server()).post('/stock/suppliers'), keeper)
      .send({ name: 'Ak Ýol', phone: '+99365000001', note: 'Sişenbe günleri' })
      .expect(201);
    const place = await as(request(server()).post('/stock/places'), keeper)
      .send({ nameEn: 'Bar', nameRu: 'Бар' })
      .expect(201);
    // Not the branch's first place — two were made in beforeEach — so the
    // default stays where deliveries already land.
    expect(place.body.isDefault).toBe(false);

    const renamed = await as(
      request(server()).patch(`/stock/suppliers/${supplier.body.id}`),
      keeper,
    ).send({ name: 'Ak Ýol söwda', isActive: false });
    expect(renamed.status).toBe(200);
    expect(renamed.body.isActive).toBe(false);

    const suppliers = await as(request(server()).get('/stock/suppliers'), looker);
    expect(suppliers.body.map((s: { name: string }) => s.name)).toContain('Ak Ýol söwda');

    const places = await as(request(server()).get('/stock/places'), looker);
    expect(places.body.map((p: { nameEn: string }) => p.nameEn)).toContain('Bar');

    // Looking is not keeping.
    const refused = await as(request(server()).post('/stock/suppliers'), mover)
      .send({ name: 'Nobody' });
    expect(refused.status).toBe(403);
  });

  it('an old install still runs on menu.manage until its roles are re-seeded', async () => {
    // Every stock route answered to `menu.manage` before this card. A branch
    // whose roles have not been updated must not find its store room locked.
    const legacy = await userWith('LEGACY_ADMIN', ['menu.manage']);

    await as(request(server()).get('/stock/balances'), legacy).expect(200);
    const created = await as(request(server()).post('/stock/products'), legacy).send(newProduct);
    expect(created.status).toBe(201);
  });
});

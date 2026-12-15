import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// Who may work which warehouse (cards #135, #138).
///
/// Card #114 said a place has a responsible person and nothing more. A network
/// with a store room, a kitchen and a bar made that too little: a tenant admin
/// wants to say that this cook runs the bar, and the bar only.
///
/// The grant is on the warehouse, not the shelf (card #138): a person is put
/// in charge of a store, and the shelves behind that door follow. The rule is
/// one line — no rows means every warehouse, rows mean those — and it has to
/// hold on both sides of every stock screen: what a person sees, and what
/// they are allowed to move.
describe('who may work which warehouse', () => {
  const fixture = new AppFixture();
  let world: TestWorld;

  let store: string;
  let bar: string;
  let rice: string;
  let barWarehouseId: string;

  /** The cook who runs the bar, and nothing else. */
  let barman: string;
  /** Nobody assigned them anything: they still work the whole branch. */
  let anyone: string;

  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());

  async function userWith(name: string, warehouses: string[]): Promise<string> {
    const role = await fixture.prisma.role.create({ data: { name, scope: 'BRANCH' } });
    for (const permissionName of ['stock.view', 'stock.move', 'stock.manage']) {
      const permission = await fixture.prisma.permission.upsert({
        where: { name: permissionName },
        update: {},
        create: { name: permissionName, groupName: 'stock' },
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
    for (const warehouseId of warehouses) {
      await fixture.prisma.warehouseAccess.create({
        data: { branchId: world.branchId, warehouseId, userId: user.id },
      });
    }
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

    // Two doors, a shelf behind each: the bar is its own store, which is what
    // makes «runs the bar and nothing else» a thing that can be said at all.
    const barWarehouse = await fixture.prisma.warehouse.create({
      data: { tenantId: world.tenantId, branchId: world.branchId, nameEn: 'Bar store' },
    });
    store = (
      await fixture.prisma.storagePlace.create({
        data: { branchId: world.branchId, warehouseId: world.warehouseId, nameEn: 'Store room', isDefault: true },
      })
    ).id;
    bar = (
      await fixture.prisma.storagePlace.create({
        data: { branchId: world.branchId, warehouseId: barWarehouse.id, nameEn: 'Bar' },
      })
    ).id;
    barWarehouseId = barWarehouse.id;
    rice = (
      await fixture.prisma.stockProduct.create({
        data: { branchId: world.branchId, tenantId: world.tenantId, nameEn: 'Rice', baseUnit: 'G' },
      })
    ).id;

    barman = await userWith('BARMAN', [barWarehouseId]);
    anyone = await userWith('ANYONE', []);
  });

  const server = () => fixture.app.getHttpServer();
  const as = (r: request.Test, token: string) => r.set('Authorization', `Bearer ${token}`);

  /** Rice arrives somewhere, priced, straight into the ledger. */
  const stock = (placeId: string, qty: number, value: number) =>
    fixture.prisma.stockMovement.create({
      data: {
        id: crypto.randomUUID(),
        branchId: world.branchId,
        storagePlaceId: placeId,
        productId: rice,
        qtyDelta: qty,
        valueDelta: value,
        reason: 'PURCHASE',
        sourceKind: 'PURCHASE_LINE',
        sourceId: crypto.randomUUID(),
        occurredAt: new Date(),
      },
    });

  it('nobody assigned anything still works the whole branch', async () => {
    await stock(store, 1000, 20);
    await stock(bar, 500, 10);

    const balances = await as(request(server()).get('/stock/balances'), anyone).expect(200);
    expect(Number(balances.body.find((b: { id: string }) => b.id === rice).onHand)).toBe(1500);

    const options = await as(request(server()).get('/stock/receiving-options'), anyone).expect(200);
    // The world's own shelf counts too: whoever is assigned nothing works
    // every place the branch has, and the world comes with one.
    expect(options.body.places.map((p: { id: string }) => p.id).sort()).toEqual(
      [store, bar, world.storagePlaceId].sort(),
    );
  });

  it('a place of their own narrows what they see', async () => {
    await stock(store, 1000, 20);
    await stock(bar, 500, 10);

    const balances = await as(request(server()).get('/stock/balances'), barman).expect(200);
    // The 1000 g in the store room is not theirs to see.
    expect(Number(balances.body.find((b: { id: string }) => b.id === rice).onHand)).toBe(500);

    const options = await as(request(server()).get('/stock/receiving-options'), barman).expect(200);
    expect(options.body.places.map((p: { id: string }) => p.id)).toEqual([bar]);
  });

  it('they may take a delivery into their own place', async () => {
    await as(request(server()).post('/stock/receive'), barman)
      .send({ storagePlaceId: bar, lines: [{ productId: rice, quantity: 200, unitPrice: 0.02 }] })
      .expect(201);
  });

  it('and not into somebody else’s, however the request names it', async () => {
    // The picker never offers the store room — but a place id is a thing a
    // request can carry whether or not a screen offered it.
    const refused = await as(request(server()).post('/stock/receive'), barman).send({
      storagePlaceId: store,
      lines: [{ productId: rice, quantity: 200, unitPrice: 0.02 }],
    });
    expect(refused.status).toBe(403);

    const written = await as(request(server()).post('/stock/write-off'), barman).send({
      productId: rice,
      quantity: 10,
      reason: 'SPOILED',
      storagePlaceId: store,
    });
    expect(written.status).toBe(403);
  });

  it('a transfer is refused at either end', async () => {
    await stock(bar, 500, 10);
    await stock(store, 500, 10);

    const out = await as(request(server()).post('/stock/transfer'), barman)
      .send({ productId: rice, quantity: 100, fromPlaceId: store, toPlaceId: bar });
    expect(out.status).toBe(403);

    // Carrying a sack *into* a place somebody else answers for changes their
    // shelf just as much.
    const into = await as(request(server()).post('/stock/transfer'), barman)
      .send({ productId: rice, quantity: 100, fromPlaceId: bar, toPlaceId: store });
    expect(into.status).toBe(403);
  });

  it('a delivery with no place named lands in one of theirs, not the branch default', async () => {
    await as(request(server()).post('/stock/receive'), barman)
      .send({ lines: [{ productId: rice, quantity: 300, unitPrice: 0.02 }] })
      .expect(201);

    const moved = await fixture.prisma.stockMovement.findFirst({
      where: { branchId: world.branchId, productId: rice, reason: 'PURCHASE' },
      orderBy: { occurredAt: 'desc' },
    });
    // The store room is the branch's default; it is not theirs.
    expect(moved?.storagePlaceId).toBe(bar);
  });

  it('a narrowed counter counts a place, and it has to be one of theirs', async () => {
    const whole = await as(request(server()).post('/stock/counts'), barman).send({});
    expect(whole.status).toBe(403);

    const other = await as(request(server()).post('/stock/counts'), barman)
      .send({ storagePlaceId: store });
    expect(other.status).toBe(403);

    const mine = await as(request(server()).post('/stock/counts'), barman)
      .send({ storagePlaceId: bar });
    expect(mine.status).toBe(201);

    // And somebody else's count is not theirs to open.
    const theirs = await as(request(server()).post('/stock/counts'), anyone)
      .send({ storagePlaceId: store })
      .expect(201);
    const peek = await as(request(server()).get(`/stock/counts/${theirs.body.id}`), barman);
    expect(peek.status).toBe(403);

    // В историю попадают только проведённые листы, и только своих мест:
    // чужой склад барману не виден и здесь.
    await as(request(server()).patch(`/stock/counts/${mine.body.id}`), barman)
      .send({ lines: [{ productId: rice, countedQty: 1, reason: 'SHRINKAGE' }] })
      .expect(200);
    await as(request(server()).post(`/stock/counts/${mine.body.id}/post`), barman).expect(
      201,
    );
    await as(request(server()).patch(`/stock/counts/${theirs.body.id}`), anyone)
      .send({ lines: [{ productId: rice, countedQty: 1, reason: 'SHRINKAGE' }] })
      .expect(200);
    await as(request(server()).post(`/stock/counts/${theirs.body.id}/post`), anyone).expect(
      201,
    );

    const list = await as(request(server()).get('/stock/counts'), barman).expect(200);
    expect(list.body.map((c: { id: string }) => c.id)).toEqual([mine.body.id]);
  });
});

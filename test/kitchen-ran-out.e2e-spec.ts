import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld, makeDish } from './seed-fixture';

/// The kitchen saying a dish has run out.
///
/// Only the office could stop a dish being sold, and only from the till or
/// the website. The people who find out first are standing at the stove, and
/// they had to go and find somebody — meanwhile the tablets on the tables
/// went on selling it.
describe('a cook says a dish has run out', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let token: string;
  let kitchenToken: string;

  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    token = fixture.tokenFor(world.cashierCtx);
    kitchenToken = fixture.tokenFor(world.kitchenCtx);
  });

  const server = () => fixture.app.getHttpServer();
  const auth = <T extends request.Test>(r: T) =>
    r.set('Authorization', `Bearer ${token}`);
  const cook = <T extends request.Test>(r: T) =>
    r.set('Authorization', `Bearer ${kitchenToken}`);

  const ranOut = (dishId: string, available = false) =>
    cook(request(server()).patch(`/kitchen/dishes/${dishId}/availability`))
      .send({ available });

  /// By name: the catalog renumbers dishes for the screens that draw it, so
  /// the id a cook's tablet sends is not the one that comes back.
  const catalogHas = async (name: string) => {
    const res = await auth(request(server()).get('/menu/catalog')).expect(200);
    return JSON.stringify(res.body).includes(name);
  };

  const order = (dishId: string) =>
    auth(request(server()).post('/orders')).send({
      orderType: 'DINE_IN',
      tableId: world.assignedTableId,
      items: [{ itemType: 'DISH', dishId, quantity: 1 }],
    });

  it('takes the dish off the menu', async () => {
    expect(await catalogHas('Latte')).toBe(true);

    await ranOut(world.dishId).expect(200);

    expect(await catalogHas('Latte')).toBe(false);
  });

  it('stops it being ordered from anywhere', async () => {
    await ranOut(world.dishId).expect(200);

    // The till
    await order(world.dishId).expect(400);
    // And the tablet on the table
    await request(server())
      .post('/public/orders')
      .send({
        tableId: world.assignedTableId,
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
      })
      .expect(400);
  });

  it('the till puts it back', async () => {
    await ranOut(world.dishId).expect(200);

    await auth(request(server()).patch(`/menu/dishes/${world.dishId}/active`))
      .send({ isActive: true })
      .expect(200);

    expect(await catalogHas('Latte')).toBe(true);
    await order(world.dishId).expect(201);
  });

  it('the kitchen can put it back too, having taken it off by mistake', async () => {
    await ranOut(world.dishId).expect(200);

    await ranOut(world.dishId, true).expect(200);

    expect(await catalogHas('Latte')).toBe(true);
  });

  it('leaves the dishes it was not asked about alone', async () => {
    await ranOut(world.dishId).expect(200);

    expect(await catalogHas('Espresso')).toBe(true);
  });

  it('refuses a dish that does not exist', async () => {
    await ranOut('11111111-1111-4111-8111-111111111111').expect(404);
  });

  it('refuses a dish belonging to another branch', async () => {
    // One tenant can run several cafes, and a cook at one of them has no
    // business taking a dish off another one's menu.
    const other = await fixture.prisma.branch.create({
      data: { tenantId: world.tenantId, name: 'Другой филиал' },
    });
    const theirStation = await fixture.prisma.kitchenStation.create({
      data: { branch: { connect: { id: other.id } }, name: 'Их станция' },
    });
    // The other cafe's own shelf: a card points at a product of the branch
    // whose dish it describes, and every dish needs one.
    const theirProduct = await fixture.prisma.stockProduct.create({
      data: { branchId: other.id, tenantId: world.tenantId, nameEn: 'Theirs', baseUnit: 'G' },
    });
    const theirs = await makeDish(
      fixture.prisma,
      { branchId: other.id, productId: theirProduct.id },
      {
        branchId: other.id,
        kitchenStationId: theirStation.id,
        nameEn: 'Theirs',
        nameRu: 'Их блюдо',
        nameTm: 'Theirs',
        price: 10,
      },
    );

    await ranOut(theirs.id).expect(404);

    expect(
      (await fixture.prisma.dish.findUniqueOrThrow({ where: { id: theirs.id } }))
        .isActive,
    ).toBe(true);
  });

  it('is not the right to edit the menu', async () => {
    // A cook may stop sales; the names, the prices and the categories are
    // still the office's.
    await cook(request(server()).patch(`/menu/dishes/${world.dishId}/active`))
      .send({ isActive: false })
      .expect(403);
  });

  describe('and the combos it is part of', () => {
    /// The order endpoint already refuses an inactive dish inside a combo,
    /// so offering it is only a way of wasting a guest's choice.
    it('stops offering it as a choice inside a combo', async () => {
      const before = await auth(
        request(server()).get('/menu/catalog'),
      ).expect(200);
      expect(JSON.stringify(before.body)).toContain('Latte');

      await ranOut(world.dishId).expect(200);

      const after = await auth(request(server()).get('/menu/catalog')).expect(200);
      expect(JSON.stringify(after.body)).not.toContain('Latte');
    });

    it('refuses it inside a combo at the till too', async () => {
      await ranOut(world.dishId).expect(200);

      await auth(request(server()).post('/orders'))
        .send({
          orderType: 'DINE_IN',
          tableId: world.assignedTableId,
          items: [
            {
              itemType: 'COMBO',
              comboId: world.comboId,
              quantity: 1,
              slots: [
                { comboSlotId: world.comboSlotId, dishIds: [world.dishId] },
              ],
            },
          ],
        })
        .expect(400);
    });
  });
});

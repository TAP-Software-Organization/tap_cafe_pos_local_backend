import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// «Официант может отменить блюдо после принятия» (Расул, 24 дек 2026) —
/// переключатель филиала. Включён по умолчанию: всё как раньше. Выключен —
/// принятое блюдо снимает только касса или администратор.
describe('the switch for a waiter refusing an accepted dish', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let waiterToken: string;
  let cashierToken: string;

  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    waiterToken = fixture.tokenFor(world.waiterCtx);
    cashierToken = fixture.tokenFor(world.cashierCtx);
  });

  const server = () => fixture.app.getHttpServer();

  /// Роль официанта в этом мире держит `orders.cancel`, а в настоящем
  /// справочнике ролей — нет. Здесь право забирают, как в жизни.
  const waiterAsSeeded = async () => {
    const permission = await fixture.prisma.permission.findUniqueOrThrow({
      where: { name: 'orders.cancel' },
    });
    await fixture.prisma.userPermissionOverride.create({
      data: {
        userId: world.waiterCtx.userId,
        branchId: world.branchId,
        permissionId: permission.id,
        isGranted: false,
        grantedBy: world.cashierCtx.userId,
      },
    });
  };

  const setSwitch = (waiterCanCancelAccepted: unknown) =>
    request(server())
      .patch('/settings')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ waiterCanCancelAccepted });

  const guestOrder = async () => {
    const created = await request(server())
      .post('/public/orders')
      .send({
        tableId: world.assignedTableId,
        items: [
          { itemType: 'DISH', dishId: world.dishId, quantity: 1 },
          { itemType: 'DISH', dishId: world.dishId, quantity: 2 },
        ],
      })
      .expect(201);
    return created.body.id as string;
  };

  const acceptedOrder = async () => {
    const id = await guestOrder();
    await request(server())
      .post(`/orders/${id}/accept`)
      .set('Authorization', `Bearer ${waiterToken}`)
      .expect(201);
    return reload(id);
  };

  const reload = (id: string) =>
    fixture.prisma.order.findUniqueOrThrow({
      where: { id },
      include: { items: { orderBy: { sortOrder: 'asc' } } },
    });

  const refuse = (orderId: string, itemId: string, token = waiterToken) =>
    request(server())
      .post(`/orders/${orderId}/items/${itemId}/cancel-request`)
      .set('Authorization', `Bearer ${token}`)
      .send({ reason: 'GUEST_CHANGED_MIND' });

  it('is on for a branch nobody touched: the waiter refuses as before', async () => {
    await waiterAsSeeded();
    const settings = await request(server())
      .get('/settings')
      .set('Authorization', `Bearer ${waiterToken}`)
      .expect(200);
    expect(settings.body.waiterCanCancelAccepted).toBe(true);

    const order = await acceptedOrder();
    await refuse(order.id, order.items[0].id).expect(201);
    expect((await reload(order.id)).items[0].cancelledAt).not.toBeNull();
  });

  it('off: the waiter is told why, and the dish stays on the bill', async () => {
    await waiterAsSeeded();
    const saved = await setSwitch(false).expect(200);
    expect(saved.body.waiterCanCancelAccepted).toBe(false);

    const order = await acceptedOrder();
    const res = await refuse(order.id, order.items[0].id).expect(403);
    // Старое приложение официанта показывает `message` как есть.
    expect(res.body.message).toBe(
      'Блюдо уже принято — отменить его может только касса или администратор',
    );
    expect(res.body.error).toBe('WAITER_CANCEL_OFF');

    const after = await reload(order.id);
    expect(after.items[0].cancelledAt).toBeNull();
    expect(after.items[0].cancelRequestedAt).toBeNull();
    expect(Number(after.total)).toBe(Number(order.total));
  });

  it('off: the till refuses a dish exactly as before', async () => {
    await setSwitch(false).expect(200);
    const order = await acceptedOrder();
    await refuse(order.id, order.items[0].id, cashierToken).expect(201);
    await request(server())
      .post(`/orders/${order.id}/items/${order.items[1].id}/cancel`)
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ chargeGuest: false })
      .expect(201);
  });

  it('off: a waiter who was given orders.cancel still may', async () => {
    await setSwitch(false).expect(200);
    const order = await acceptedOrder();
    await refuse(order.id, order.items[0].id).expect(201);
  });

  it('off: a dish nobody accepted yet is not covered', async () => {
    await waiterAsSeeded();
    await setSwitch(false).expect(200);
    const order = await reload(await guestOrder());
    expect(order.items[0].lockedAt).toBeNull();
    await refuse(order.id, order.items[0].id).expect(201);
  });

  it('switched back on, it works again', async () => {
    await waiterAsSeeded();
    await setSwitch(false).expect(200);
    await setSwitch(true).expect(200);
    const order = await acceptedOrder();
    await refuse(order.id, order.items[0].id).expect(201);
  });

  it('takes a boolean and nothing else; leaving it out changes nothing', async () => {
    await setSwitch(false).expect(200);
    await setSwitch(null).expect(400);
    await setSwitch('yes').expect(400);
    const res = await request(server())
      .patch('/settings')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ minOrder: 10 })
      .expect(200);
    expect(res.body.waiterCanCancelAccepted).toBe(false);
  });
});

import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// What the tablet on a table can tell the guests sitting at it.
///
/// Narrow on purpose: a tablet on a table can be picked up by anyone in the
/// room, so it carries the dishes, what the kitchen has done with each, and
/// the money — and nothing about the people working there.
describe('the guests reading their own order', () => {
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
  const read = (tableId?: string) =>
    request(server()).get(`/public/tables/${tableId ?? world.assignedTableId}/order`);

  const openOrder = async (quantity = 2) => {
    const res = await request(server())
      .post('/orders')
      .set('Authorization', `Bearer ${token}`)
      .send({
        orderType: 'DINE_IN',
        tableId: world.assignedTableId,
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity }],
      })
      .expect(201);
    return res.body.id as string;
  };

  it('says there is nothing when the table is empty', async () => {
    const res = await read().expect(200);

    expect(res.body).toEqual({ order: null });
  });

  it('lists the dishes, the quantities and the money', async () => {
    await openOrder(2);

    const res = await read().expect(200);

    expect(res.body.order.items).toEqual([
      expect.objectContaining({ quantity: 2, totalPrice: '20.00' }),
    ]);
    expect(res.body.order.subtotal).toBe('20.00');
    expect(res.body.order.total).toBe('20.00');
    expect(res.body.order.orderNumber).toEqual(expect.any(Number));
  });

  it('says what the kitchen has done with each dish', async () => {
    // The question a guest actually has while waiting.
    const orderId = await openOrder(1);
    await request(server())
      .post(`/orders/${orderId}/send-to-kitchen`)
      .set('Authorization', `Bearer ${token}`)
      .expect(201);

    const res = await read().expect(200);

    expect(res.body.order.items[0].status).not.toBe('PENDING');
  });

  it('answers in the language the tablet is set to', async () => {
    await openOrder(1);

    const ru = await read().expect(200);
    const tm = await request(server())
      .get(`/public/tables/${world.assignedTableId}/order?lang=tm`)
      .expect(200);

    expect(ru.body.order.items[0].name).toBe('Latte');
    expect(tm.body.order.items[0].name).toBe('Latte');
    const withRu = await request(server())
      .get(`/public/tables/${world.assignedTableId}/order?lang=ru`)
      .expect(200);
    expect(withRu.body.order.items[0].name).toBe('Латте');
  });

  it('tells nobody who is working there', async () => {
    await openOrder(1);

    const res = await read().expect(200);
    const body = JSON.stringify(res.body);

    expect(body).not.toContain('createdBy');
    expect(body).not.toContain('servedBy');
    expect(body).not.toContain(world.waiterId);
    expect(res.body.order.items[0].id).toBeUndefined();
  });

  it('says once the bill has been asked for', async () => {
    const orderId = await openOrder(1);
    await request(server())
      .post(`/orders/${orderId}/bill`)
      .set('Authorization', `Bearer ${token}`)
      .expect(201);

    const res = await read().expect(200);

    expect(res.body.order.billRequested).toBe(true);
  });

  it('answers for a table pushed into a banquet with the banquet s order', async () => {
    // The guest is at the same party, and that is the bill their dishes are
    // on.
    await openOrder(1);
    await fixture.prisma.diningTable.update({
      where: { id: world.otherTableId },
      data: { parentTableId: world.assignedTableId },
    });

    const res = await read(world.otherTableId).expect(200);

    expect(res.body.order).not.toBeNull();
    expect(res.body.order.subtotal).toBe('10.00');
  });

  it('refuses a table that does not exist', async () => {
    await read('00000000-0000-4000-8000-0000000000ff').expect(404);
  });
});

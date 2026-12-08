import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// The delivery and takeaway cards on the orders screen carry numbers instead
/// of a floor plan, and the second number — "how many want the cashier" — used
/// to mean "order status is PENDING".
///
/// That missed the orders the card exists for. An order arriving over sync
/// from the remote server lands already OPEN: on the server that took it, it
/// is a finished, paid order. But none of its lines has been accepted here,
/// so the cashier still has to take it. The count follows the lines now.
describe('table-less counts', () => {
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

  const counts = async () => {
    const res = await request(server())
      .get('/orders/counts')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    return res.body as {
      DELIVERY: { active: number; pending: number };
      TAKEAWAY: { active: number; pending: number };
    };
  };

  const create = (body: Record<string, unknown>) =>
    request(server())
      .post('/orders')
      .set('Authorization', `Bearer ${token}`)
      .send({
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
        ...body,
      })
      .expect(201);

  const delivery = () =>
    create({ orderType: 'DELIVERY', deliveryAddress: 'A street' });

  const takeaway = () => create({ orderType: 'TAKEAWAY' });

  /// What a synced order looks like once it has landed: open, but with lines
  /// nobody here has taken.
  const unaccept = (orderId: string) =>
    fixture.prisma.$transaction([
      fixture.prisma.order.update({
        where: { id: orderId },
        data: { orderStatus: 'OPEN' },
      }),
      fixture.prisma.orderItem.updateMany({
        where: { orderId },
        data: { lockedAt: null, printedAt: null },
      }),
    ]);

  it('starts at nothing', async () => {
    expect(await counts()).toEqual({
      DELIVERY: { active: 0, pending: 0 },
      TAKEAWAY: { active: 0, pending: 0 },
      STAFF: { active: 0, pending: 0 },
    });
  });

  it('counts an order the cashier took as active, not pending', async () => {
    await delivery();
    expect(await counts()).toMatchObject({ DELIVERY: { active: 1, pending: 0 } });
  });

  it('counts an open order with an unaccepted line as pending', async () => {
    const res = await delivery();
    await unaccept(res.body.id);

    expect(await counts()).toMatchObject({ DELIVERY: { active: 1, pending: 1 } });
  });

  it('counts an order still in PENDING as pending', async () => {
    const res = await takeaway();
    await fixture.prisma.order.update({
      where: { id: res.body.id },
      data: { orderStatus: 'PENDING' },
    });

    expect(await counts()).toMatchObject({ TAKEAWAY: { active: 1, pending: 1 } });
  });

  it('keeps delivery and takeaway apart', async () => {
    const one = await delivery();
    await unaccept(one.body.id);
    await takeaway();

    expect(await counts()).toEqual({
      DELIVERY: { active: 1, pending: 1 },
      TAKEAWAY: { active: 1, pending: 0 },
      STAFF: { active: 0, pending: 0 },
    });
  });

  it('ignores a cancelled line that was never accepted', async () => {
    const res = await delivery();
    await unaccept(res.body.id);
    await fixture.prisma.orderItem.updateMany({
      where: { orderId: res.body.id },
      data: { cancelledAt: new Date() },
    });

    expect(await counts()).toMatchObject({ DELIVERY: { active: 1, pending: 0 } });
  });

  it('drops closed and cancelled orders from both numbers', async () => {
    const res = await delivery();
    await unaccept(res.body.id);
    await fixture.prisma.order.update({
      where: { id: res.body.id },
      data: { orderStatus: 'CANCELLED' },
    });

    expect(await counts()).toMatchObject({ DELIVERY: { active: 0, pending: 0 } });
  });
});

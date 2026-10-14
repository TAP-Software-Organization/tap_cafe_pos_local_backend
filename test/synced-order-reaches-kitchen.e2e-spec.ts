import request from 'supertest';
import { AppFixture } from './app-fixture';
import { AutoPrintService } from '../src/modules/kitchen/auto-print.service';
import { TestWorld, buildWorld } from './seed-fixture';

/// An order placed on the website is built by the remote server and arrives
/// here by sync. The remote snapshots the dish's name, price and portion onto
/// the line — but not the station the kitchen makes it at, which the till
/// stamps when it takes a line itself.
///
/// Those unstamped lines routed nowhere. A cafe with one station fell back to
/// it and nobody noticed; a cafe with two had nothing to fall back to, so
/// every line of an accepted delivery was dropped — and a ticket with no
/// lines left the kitchen screen altogether. The order sat on the pass,
/// accepted and invisible, and the food was never cooked.
describe('an order that arrived by sync, unstamped', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let cashier: string;
  let autoPrint: AutoPrintService;

  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    cashier = fixture.tokenFor(world.cashierCtx);
    autoPrint = fixture.app.get(AutoPrintService);
  });

  const api = () => request(fixture.app.getHttpServer());

  /// A second station, so there is no single place to fall back to — which is
  /// every cafe that has a grill and a bar.
  const secondStation = () =>
    fixture.prisma.kitchenStation.create({
      data: { branchId: world.branchId, name: 'Grill' },
    });

  /// A delivery as the remote writes it: priced and snapshotted, lines locked
  /// because the guest already confirmed them, and no station on any line.
  const syncedDelivery = async () => {
    const order = await fixture.prisma.order.create({
      data: {
        tenantId: world.tenantId,
        branchId: world.branchId,
        orderNumber: 901,
        orderType: 'DELIVERY',
        orderStatus: 'PENDING',
        items: {
          create: [
            {
              itemType: 'DISH',
              dishId: world.dishId,
              kitchenStationId: null,
              nameSnapshot: 'Plov',
              priceSnapshot: 20,
              quantity: 1,
              unitPrice: 20,
              totalPrice: 20,
            },
          ],
        },
      },
      include: { items: true },
    });
    return order;
  };

  /// Everything on the pass, as a kitchen screen with no station filter sees
  /// it.
  const queue = async (stationId?: string) => {
    const res = await api()
      .get('/kitchen/queue' + (stationId ? `?stationId=${stationId}` : ''))
      .set('Authorization', `Bearer ${fixture.tokenFor(world.kitchenCtx)}`)
      .expect(200);
    return res.body as any[];
  };

  /// Accepting is what hands the order to the kitchen, by way of a quiet
  /// period on a wall-clock timer. These drive the flush itself: what is
  /// under test is where the lines are routed, not that setTimeout works.
  const accept = async (id: string) => {
    await api()
      .post(`/orders/${id}/accept`)
      .set('Authorization', `Bearer ${cashier}`)
      .expect(201);
    await autoPrint.flush(id);
  };

  it('reaches the kitchen once accepted, although the line carries no station', async () => {
    await secondStation();
    const order = await syncedDelivery();

    await accept(order.id);

    const tickets = await queue();
    expect(tickets.map((t) => t.orderNumber)).toContain(901);
  });

  it('lands on the station its dish is made at', async () => {
    await secondStation();
    const order = await syncedDelivery();

    await accept(order.id);

    // The seeded dish belongs to the seeded station, so that screen gets it
    // and the grill does not.
    const mine = await queue(world.stationId);
    expect(mine.map((t) => t.orderNumber)).toContain(901);

    const grill = await fixture.prisma.kitchenStation.findFirst({
      where: { branchId: world.branchId, name: 'Grill' },
    });
    const theirs = await queue(grill!.id);
    expect(theirs.map((t) => t.orderNumber)).not.toContain(901);
  });

  it('still prefers the station stamped on the line when there is one', async () => {
    // The stamp is a snapshot: moving a dish to another station tomorrow must
    // not re-route a ticket already in the kitchen's hands.
    const grill = await secondStation();
    const order = await syncedDelivery();
    await fixture.prisma.orderItem.updateMany({
      where: { orderId: order.id },
      data: { kitchenStationId: grill.id },
    });

    await accept(order.id);

    expect((await queue(grill.id)).map((t) => t.orderNumber)).toContain(901);
    expect((await queue(world.stationId)).map((t) => t.orderNumber)).not.toContain(901);
  });

  it('reaches the one station a small cafe has, as it always did', async () => {
    // No second station here: the old fallback still has to work.
    const order = await syncedDelivery();

    await accept(order.id);

    expect((await queue()).map((t) => t.orderNumber)).toContain(901);
  });
});

import request from 'supertest';
import { AppFixture } from './app-fixture';
import { AutoPrintService } from '../src/modules/kitchen/auto-print.service';
import { TestWorld, buildWorld } from './seed-fixture';

/// Every accepted order reaches the kitchen, printer or no printer.
///
/// The order became SENT_TO_KITCHEN only once a ticket had physically
/// printed, and the kitchen screens list orders by sentAt. A branch with no
/// printer configured — which is every branch that works off the screen —
/// took deliveries, takeaways and bookings that the kitchen never saw.
describe('the kitchen hears about every order it has to cook', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let token: string;
  let kitchenToken: string;
  let autoPrint: AutoPrintService;

  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    token = fixture.tokenFor(world.cashierCtx);
    kitchenToken = fixture.tokenFor(world.kitchenCtx);
    autoPrint = fixture.app.get(AutoPrintService);
    // No printer anywhere: the state a cafe that reads its screens is in.
    await fixture.prisma.kitchenStation.updateMany({
      data: { printerIp: null },
    });
  });

  const server = () => fixture.app.getHttpServer();
  const auth = <T extends request.Test>(r: T) =>
    r.set('Authorization', `Bearer ${token}`);

  const place = async (body: Record<string, unknown>) => {
    const res = await auth(request(server()).post('/orders'))
      .send({
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
        ...body,
      })
      .expect(201);
    return res.body.id as string;
  };

  const onThePass = async () => {
    const res = await request(server())
      .get('/kitchen/queue')
      .set('Authorization', `Bearer ${kitchenToken}`)
      .expect(200);
    const orders = (res.body.orders ?? res.body) as { id: string }[];
    return orders.map((o) => o.id);
  };

  it('puts a delivery on the pass', async () => {
    const id = await place({
      orderType: 'DELIVERY',
      deliveryAddress: 'Ashgabat, Oguzhan 12',
    });

    await autoPrint.flush(id);

    expect(await onThePass()).toContain(id);
  });

  it('puts a takeaway on the pass', async () => {
    const id = await place({ orderType: 'TAKEAWAY' });

    await autoPrint.flush(id);

    expect(await onThePass()).toContain(id);
  });

  it('puts a dine-in order on the pass', async () => {
    const id = await place({
      orderType: 'DINE_IN',
      tableId: world.assignedTableId,
    });

    await autoPrint.flush(id);

    expect(await onThePass()).toContain(id);
  });

  it('leaves an order nobody has accepted off it', async () => {
    // A guest's dish is not the kitchen's until a waiter says so, and that
    // rule is older and more important than any of this.
    await request(server())
      .post('/public/orders')
      .send({
        tableId: world.assignedTableId,
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
      })
      .expect(201);
    const pending = await fixture.prisma.order.findFirstOrThrow({
      where: { orderStatus: 'PENDING' },
    });

    await autoPrint.flush(pending.id);

    expect(await onThePass()).not.toContain(pending.id);
  });

  it('puts it on the pass the moment a waiter accepts it', async () => {
    await request(server())
      .post('/public/orders')
      .send({
        tableId: world.assignedTableId,
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
      })
      .expect(201);
    const pending = await fixture.prisma.order.findFirstOrThrow({
      where: { orderStatus: 'PENDING' },
    });

    await auth(
      request(server()).post(`/orders/${pending.id}/accept`),
    ).expect(201);
    await autoPrint.flush(pending.id);

    expect(await onThePass()).toContain(pending.id);
  });
});

import request from 'supertest';
import { AppFixture } from './app-fixture';
import { AutoPrintService } from '../src/modules/kitchen/auto-print.service';
import { RealtimeGateway } from '../src/modules/realtime/realtime.gateway';
import { TestWorld, buildWorld } from './seed-fixture';

/// «В принятых заказах неактивна кнопка назначить курьера» (Расул, 4 дек).
///
/// Касса предлагает курьера только заказу, у которого есть sentAt, — ровно то,
/// что проверяет /couriers/assign. Но принятие отвечает кассе раньше, чем заказ
/// доходит до кухни: в ответе и в ORDER_UPDATED он ещё OPEN без sentAt. Кухне
/// его отдаёт очередь печати мгновением позже — и кассе об этом не говорила.
/// Касса держала принятую доставку «без кухни», и кнопки не было, пока список
/// не перечитывался по другому поводу.
describe('an accepted delivery reaching the kitchen', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let cashier: string;
  let pushed: { ids: string[]; payload: any }[];
  let autoPrint: AutoPrintService;

  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    cashier = fixture.tokenFor(world.cashierCtx);
    autoPrint = fixture.app.get(AutoPrintService);
    pushed = [];
    jest
      .spyOn(fixture.app.get(RealtimeGateway), 'notifyUsers')
      .mockImplementation((ids: string[], payload: unknown) => {
        pushed.push({ ids, payload });
      });
  });

  const api = () => request(fixture.app.getHttpServer());

  /// A guest's delivery as it lands from the website: waiting for the cafe.
  const guestOrder = (orderType: 'DELIVERY' | 'TAKEAWAY' = 'DELIVERY') =>
    fixture.prisma.order.create({
      data: {
        tenantId: world.tenantId,
        branchId: world.branchId,
        orderNumber: 902,
        orderType,
        orderStatus: 'PENDING',
        deliveryAddress: orderType === 'DELIVERY' ? 'Oguzhan 12' : null,
        items: {
          create: [
            {
              itemType: 'DISH',
              dishId: world.dishId,
              nameSnapshot: 'Plov',
              priceSnapshot: 20,
              quantity: 1,
              unitPrice: 20,
              totalPrice: 20,
            },
          ],
        },
      },
    });

  /// What the cashier was last told about this order.
  const lastToldCashier = (orderId: string) =>
    pushed
      .filter(
        (p) =>
          p.ids.includes(world.cashierCtx.userId) &&
          p.payload?.order?.id === orderId,
      )
      .map((p) => p.payload.order)
      .pop();

  /// The kitchen gets the order on a timer of its own (half a minute in the
  /// fixture); drive it here — what is under test is what the till hears.
  const reachKitchen = (orderId: string) => autoPrint.flush(orderId);

  const accept = (orderId: string) =>
    api()
      .post(`/orders/${orderId}/accept`)
      .set('Authorization', `Bearer ${cashier}`)
      .expect(201);

  it('answers the accept before the kitchen has it — the gap the till fell into', async () => {
    const order = await guestOrder();

    const res = await accept(order.id);

    expect(res.body.orderStatus).toBe('OPEN');
    expect(res.body.sentAt).toBeNull();
  });

  it('tells the till once the kitchen has it, with sentAt', async () => {
    const order = await guestOrder();

    await accept(order.id);
    await reachKitchen(order.id);

    const told = lastToldCashier(order.id);
    expect(told?.sentAt).toBeTruthy();
    expect(told?.orderStatus).toBe('SENT_TO_KITCHEN');
  });

  it('and then a courier can be named on it', async () => {
    const order = await guestOrder();
    const user = await fixture.prisma.user.create({
      data: { tenantId: world.tenantId, phone: '+99365000009', username: 'Merdan' },
    });
    const courier = await fixture.prisma.courier.create({
      data: { userId: user.id, branchId: world.branchId, vehicleType: 'BIKE' },
    });

    await accept(order.id);
    await reachKitchen(order.id);

    const res = await api()
      .post('/couriers/assign')
      .set('Authorization', `Bearer ${cashier}`)
      .send({ orderId: order.id, courierId: courier.id })
      .expect(201);
    expect(res.body.status).toBe('PENDING_ACCEPTANCE');
  });

  it('a delivery the cashier takes down itself is told the same way', async () => {
    const res = await api()
      .post('/orders')
      .set('Authorization', `Bearer ${cashier}`)
      .send({
        orderType: 'DELIVERY',
        deliveryAddress: 'Oguzhan 12',
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
      })
      .expect(201);

    await reachKitchen(res.body.id);

    const told = lastToldCashier(res.body.id);
    expect(told?.sentAt).toBeTruthy();
  });

  it('does not ring the till a second time for a takeaway', async () => {
    const order = await guestOrder('TAKEAWAY');

    await accept(order.id);
    const before = pushed.length;
    await reachKitchen(order.id);

    const stored = await fixture.prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(stored.sentAt).not.toBeNull();
    expect(pushed.length).toBe(before);
  });
});

import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// Доля персонала в услуге (Расул, 17 дек 2026: «деньги за сервис, чтобы
/// считать сколько давать официантам»).
///
/// До этого «Заработано» у официанта складывалось из всех наценок подряд. В
/// бильярдной это значило, что ему засчитывали стоимость партий: время стола
/// — тоже услуга. Теперь считается только назначенная персоналу доля, и
/// берётся она из снимка в строке заказа, а не из справочника.
describe('доля официанта в услугах', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let cashier: string;
  let waiter: string;

  const server = () => fixture.app.getHttpServer();
  const as = (token: string) => ({ Authorization: `Bearer ${token}` });

  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    cashier = fixture.tokenFor(world.cashierCtx);
    waiter = fixture.tokenFor(world.waiterCtx);
  });

  /// Услуга в справочнике: наценка на всё, что за столом.
  const service = (name: string, amount: number, staffSharePercent: number) =>
    request(server())
      .post('/settings/service-charges')
      .set(as(cashier))
      .send({ name, chargeType: 'PERCENT', amount, isAuto: true, staffSharePercent })
      .expect(201);

  /// Заказ за столом официанта, оплаченный и закрытый.
  const settledOrder = async (quantity = 1) => {
    const order = await request(server())
      .post('/orders')
      .set(as(cashier))
      .send({
        orderType: 'DINE_IN',
        tableId: world.assignedTableId,
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity }],
        overrideBookingHold: true,
      })
      .expect(201);
    const total = Number(order.body.total);
    await request(server())
      .post(`/orders/${order.body.id}/payments`)
      .set(as(cashier))
      .send({ type: 'CASH', amount: total })
      .expect(201);
    await fixture.prisma.order.update({
      where: { id: order.body.id },
      data: { orderStatus: 'CLOSED', closedAt: new Date() },
    });
    return { id: order.body.id as string, total };
  };

  const earnings = async () =>
    (await request(server()).get('/orders/earnings').set(as(waiter)).expect(200)).body;

  it('официанту идёт только назначенная доля, а не вся наценка', async () => {
    // Пятнадцать процентов за обслуживание, из них официантам половина.
    await service('Обслуживание', 15, 50);

    await settledOrder(2);

    // Еда на 20, обслуживание 3.00, официанту половина — 1.50.
    const money = await earnings();
    expect(money.today.serviceCharge).toBe('1.50');
    expect(money.today.turnover).toBe('23.00');
    expect(money.allTime.serviceCharge).toBe('1.50');
  });

  /// Главный случай бильярдной: время стола — услуга, но не деньги зала.
  it('услуга без доли в заработок не попадает', async () => {
    await service('VIP-кабинка', 20, 0);

    await settledOrder(2);

    const money = await earnings();
    expect(money.today.serviceCharge).toBe('0.00');
    // Оборот при этом его: заказ за его столом.
    expect(money.today.turnover).toBe('24.00');
  });

  it('две услуги с разной долей складываются каждая по своей', async () => {
    await service('Обслуживание', 10, 50);
    await service('Музыка', 10, 20);

    await settledOrder(10);

    // Еда на 100: обслуживание 10 (официанту 5.00), музыка 10 (ему 2.00).
    const money = await earnings();
    expect(money.today.serviceCharge).toBe('7.00');
  });

  /// Долю меняют на будущее, а не задним числом.
  it('смена доли не переписывает уже заработанное', async () => {
    const created = await service('Обслуживание', 15, 50);
    await settledOrder(2);
    expect((await earnings()).today.serviceCharge).toBe('1.50');

    await request(server())
      .patch(`/settings/service-charges/${created.body.id}`)
      .set(as(cashier))
      .send({ staffSharePercent: 100 })
      .expect(200);

    // Вчерашний заказ остался при своей доле.
    expect((await earnings()).today.serviceCharge).toBe('1.50');

    // А новый считается уже по новой.
    await settledOrder(2);
    expect((await earnings()).today.serviceCharge).toBe('4.50');
  });

  it('незакрытый заказ ещё никому не заплатил', async () => {
    await service('Обслуживание', 15, 50);
    await request(server())
      .post('/orders')
      .set(as(cashier))
      .send({
        orderType: 'DINE_IN',
        tableId: world.assignedTableId,
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 2 }],
        overrideBookingHold: true,
      })
      .expect(201);

    expect((await earnings()).today.serviceCharge).toBe('0.00');
  });
});

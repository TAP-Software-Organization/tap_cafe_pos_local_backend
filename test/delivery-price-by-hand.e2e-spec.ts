import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// Цену поездки назначает филиал — но последнее слово за кассиром.
///
/// Поле было и ушло: цифра приходила из запроса, касса вводила её в каждый
/// заказ, и одна и та же поездка стоила столько, сколько вспомнил принявший
/// звонок. Цену забрали филиалу — и кассир, принимающий доставку по
/// телефону, остался без того, что знает он один: адрес за городом, второй
/// подъём на этаж, свой человек.
///
/// Теперь это правка поверх, и живёт она в своей колонке. Просто записать
/// её в `delivery_fee` было нельзя: пересчёт читает цену филиала заново при
/// каждом изменении корзины — ради порога бесплатной доставки — и стёр бы
/// сказанное кассиром первым же добавленным блюдом.
describe('a delivery price set by hand', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let token: string;

  beforeAll(async () => {
    await fixture.start();
  });
  afterAll(async () => {
    await fixture.stop();
  });

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    token = fixture.tokenFor(world.cashierCtx);
  });

  const server = () => fixture.app.getHttpServer();

  const branch = (data: Record<string, unknown>) =>
    fixture.prisma.branch.update({ where: { id: world.cashierCtx.branchId }, data });

  const open = async (extra: Record<string, unknown> = {}) => {
    const res = await request(server())
      .post('/orders')
      .set('Authorization', `Bearer ${token}`)
      .send({
        orderType: 'DELIVERY',
        deliveryAddress: 'Мир 3, дом 8',
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
        ...extra,
      })
      .expect(201);
    return res.body as { id: string; deliveryFee: string; total: string };
  };

  it('без цифры от кассы платят столько, сколько сказал филиал', async () => {
    await branch({ deliveryFee: 12 });

    const order = await open();

    expect(Number(order.deliveryFee)).toBe(12);
  });

  it('цифра от кассы и есть цена поездки', async () => {
    await branch({ deliveryFee: 12 });

    const order = await open({ deliveryFee: 30 });

    expect(Number(order.deliveryFee)).toBe(30);
    const row = await fixture.prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(Number(row.deliveryFeeOverride)).toBe(30);
  });

  it('ноль — тоже ответ: эту поездку везут бесплатно', async () => {
    await branch({ deliveryFee: 12 });

    const order = await open({ deliveryFee: 0 });

    expect(Number(order.deliveryFee)).toBe(0);
  });

  it('пересчёт корзины цену не стирает', async () => {
    // Ровно то, из-за чего понадобилась отдельная колонка: добавленное
    // блюдо пересчитывает заказ целиком.
    await branch({ deliveryFee: 12 });
    const order = await open({ deliveryFee: 30 });

    await request(server())
      .post(`/orders/${order.id}/items`)
      .set('Authorization', `Bearer ${token}`)
      .send({ itemType: 'DISH', dishId: world.dishId, quantity: 1 })
      .expect(201);

    const row = await fixture.prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(Number(row.deliveryFee)).toBe(30);
  });

  it('порог бесплатной доставки руками поставленную цену не трогает', async () => {
    // Порог — правило прайса, а эту цену назвали, уже зная заказ.
    await branch({ deliveryFee: 12, freeDeliveryFrom: 5 });

    const order = await open({ deliveryFee: 30 });

    expect(Number(order.deliveryFee)).toBe(30);
  });

  it('а без неё порог работает, как работал', async () => {
    await branch({ deliveryFee: 12, freeDeliveryFrom: 5 });

    const order = await open();

    expect(Number(order.deliveryFee)).toBe(0);
  });

  it('заказ «с собой» за поездку не платит, что бы ни прислали', async () => {
    await branch({ deliveryFee: 12 });

    const res = await request(server())
      .post('/orders')
      .set('Authorization', `Bearer ${token}`)
      .send({
        orderType: 'TAKEAWAY',
        deliveryFee: 30,
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
      })
      .expect(201);

    expect(Number(res.body.deliveryFee)).toBe(0);
    const row = await fixture.prisma.order.findUniqueOrThrow({ where: { id: res.body.id } });
    expect(row.deliveryFeeOverride).toBeNull();
  });

  it('квота называет ту же цену, что и заказ', async () => {
    // Счёт на экране кассы, расходящийся со счётом гостя, хуже, чем никакой.
    await branch({ deliveryFee: 12 });

    const res = await request(server())
      .post('/orders/quote')
      .set('Authorization', `Bearer ${token}`)
      .send({
        orderType: 'DELIVERY',
        deliveryFee: 30,
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
      })
      .expect(201);

    expect(Number(res.body.deliveryFee)).toBe(30);
  });

  it('отрицательной цены поездки не бывает', async () => {
    await request(server())
      .post('/orders')
      .set('Authorization', `Bearer ${token}`)
      .send({
        orderType: 'DELIVERY',
        deliveryAddress: 'Мир 3, дом 8',
        deliveryFee: -5,
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
      })
      .expect(400);
  });
});

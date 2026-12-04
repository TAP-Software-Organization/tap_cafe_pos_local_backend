import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// Гость передумал, куда везти.
///
/// Заказ по телефону записывают под разговор, и половина сказанного меняется
/// в этом же разговоре: «нет, на работу», «перезвоните на другой номер»,
/// «и без лука, пожалуйста». Касса умела в живом заказе всё, кроме этого:
/// дописать блюда, уменьшить строку, сменить тип, перенести на стол — а
/// адрес нет. Поправить адрес стоило отмены заказа и набора его заново.
describe('fixing what the guest dictated', () => {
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

  const open = async (
    orderType: 'TAKEAWAY' | 'DELIVERY' | 'DINE_IN',
    extra: Record<string, unknown> = {},
  ) => {
    const res = await request(server())
      .post('/orders')
      .set('Authorization', `Bearer ${token}`)
      .send({
        orderType,
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
        ...extra,
      })
      .expect(201);
    return res.body as {
      id: string;
      orderNumber: number;
      total: string;
      deliveryFee: string;
    };
  };

  const edit = (orderId: string, body: Record<string, unknown>, as = token) =>
    request(server())
      .patch(`/orders/${orderId}/details`)
      .set('Authorization', `Bearer ${as}`)
      .send(body);

  const branchFee = async () => {
    const branch = await fixture.prisma.branch.findUniqueOrThrow({
      where: { id: world.cashierCtx.branchId },
    });
    return Number(branch.deliveryFee);
  };

  it('тот же заказ: другой адрес, тот же номер и те же блюда', async () => {
    const order = await open('DELIVERY', {
      deliveryAddress: 'Мир 3, дом 8',
      customerPhone: '+99365000000',
    });

    const res = await edit(order.id, {
      deliveryAddress: 'Берзеньги, 12',
      customerPhone: '+99361000000',
      note: 'позвонить за десять минут',
    }).expect(200);

    expect(res.body.id).toBe(order.id);
    expect(res.body.orderNumber).toBe(order.orderNumber);
    expect(res.body.items).toHaveLength(1);
    expect(res.body.deliveryAddress).toBe('Берзеньги, 12');
    expect(res.body.customerPhone).toBe('+99361000000');
    expect(res.body.note).toBe('позвонить за десять минут');
  });

  it('чего нет в запросе — не трогают', async () => {
    const order = await open('DELIVERY', {
      deliveryAddress: 'Мир 3, дом 8',
      customerPhone: '+99365000000',
      note: 'без лука',
    });

    const res = await edit(order.id, { deliveryAddress: 'Берзеньги, 12' }).expect(200);

    expect(res.body.customerPhone).toBe('+99365000000');
    expect(res.body.note).toBe('без лука');
  });

  it('пустая строка стирает заметку', async () => {
    const order = await open('TAKEAWAY', { note: 'без лука' });

    const res = await edit(order.id, { note: '' }).expect(200);

    expect(res.body.note).toBeNull();
  });

  it('у доставки адрес не стереть — везти будет некуда', async () => {
    const order = await open('DELIVERY', { deliveryAddress: 'Мир 3, дом 8' });

    const res = await edit(order.id, { deliveryAddress: '   ' }).expect(400);
    expect(String(res.body.message)).toMatch(/address/i);

    const kept = await fixture.prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(kept.deliveryAddress).toBe('Мир 3, дом 8');
  });

  it('своя цена поездки переписывает счёт', async () => {
    const order = await open('DELIVERY', { deliveryAddress: 'Мир 3, дом 8' });
    const food = Number(order.total) - Number(order.deliveryFee);

    const res = await edit(order.id, { deliveryFee: 25 }).expect(200);

    expect(Number(res.body.deliveryFee)).toBe(25);
    expect(Number(res.body.total)).toBe(food + 25);
  });

  it('null возвращает цену филиала', async () => {
    const fee = await branchFee();
    const order = await open('DELIVERY', {
      deliveryAddress: 'Мир 3, дом 8',
      deliveryFee: 25,
    });
    expect(Number(order.deliveryFee)).toBe(25);

    const res = await edit(order.id, { deliveryFee: null }).expect(200);

    expect(Number(res.body.deliveryFee)).toBe(fee);
  });

  it('у «с собой» цены поездки нет', async () => {
    const order = await open('TAKEAWAY');

    await edit(order.id, { deliveryFee: 25 }).expect(400);
  });

  it('закрытый заказ не правят', async () => {
    const order = await open('TAKEAWAY');
    await request(server())
      .post(`/orders/${order.id}/cancel`)
      .set('Authorization', `Bearer ${token}`)
      .send({ reason: 'OTHER' })
      .expect(201);

    await edit(order.id, { note: 'поздно' }).expect(400);
  });

  it('официант правит, пока заказ его: после принятия — только касса', async () => {
    const waiterToken = fixture.tokenFor(world.waiterCtx);
    const order = await open('TAKEAWAY');

    await edit(order.id, { note: 'поздно' }, waiterToken).expect(403);
  });
});

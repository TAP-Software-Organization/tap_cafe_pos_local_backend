import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// Район курьерской службы на кассе (#191, Расул, 24 дек 2026).
///
/// Список с ценами кладёт в филиал облако. Заказ с районом облако само отдаёт
/// городским курьерам, поэтому цена поездки — тариф службы, и ничья больше:
/// с другой ценой касса и курьер назвали бы разные суммы.
describe('a district of the courier service at the till', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let token: string;

  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    token = fixture.tokenFor(world.cashierCtx);
    await branch({
      deliveryFee: 12,
      freeDeliveryFrom: 1,
      deliveryFeeToCafe: true,
      deliveryRegions: [{ id: 3, name: 'Ак Базар', fee: 20 }, { id: 7, name: 'Нур, школа 6', fee: 25.5 }, { id: 9, name: 'Без цены', fee: null }],
    });
  });

  const branch = (data: Record<string, unknown>) =>
    fixture.prisma.branch.update({ where: { id: world.cashierCtx.branchId }, data });
  const call = (method: 'get' | 'post' | 'patch', path: string, body?: object) =>
    request(fixture.app.getHttpServer())[method](path).set('Authorization', `Bearer ${token}`).send(body);
  const items = () => [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }];
  const open = async (extra: Record<string, unknown> = {}, status = 201) =>
    (
      await call('post', '/orders', {
        orderType: 'DELIVERY', deliveryAddress: 'Мир 3, дом 8', customerPhone: '+99365112233', items: items(), ...extra,
      }).expect(status)
    ).body;
  const row = (id: string) => fixture.prisma.order.findUniqueOrThrow({ where: { id } });
  const shape = async (id: string) => {
    const o = await row(id);
    return { region: o.deliveryRegionId, name: o.deliveryRegion, fee: Number(o.deliveryFee), toCafe: o.deliveryFeeToCafe, food: Number(o.total) - Number(o.deliveryFee) - Number(o.subtotal) };
  };

  it('отдаёт список районов; район без цены не предлагает; без службы список пуст', async () => {
    expect((await call('get', '/orders/delivery-regions').expect(200)).body).toEqual({
      regions: [{ id: 3, name: 'Ак Базар', fee: 20 }, { id: 7, name: 'Нур, школа 6', fee: 25.5 }],
    });
    await fixture.prisma.$executeRaw`UPDATE branches SET delivery_regions = NULL`;
    expect((await call('get', '/orders/delivery-regions').expect(200)).body).toEqual({ regions: [] });
  });

  it('цена района — и в расчёте корзины, и в заказе: ни порог, ни цена от руки, ни настройка филиала её не меняют', async () => {
    const quote = await call('post', '/orders/quote', { orderType: 'DELIVERY', deliveryRegionId: 7, deliveryFee: 1, items: items() });
    expect(Number(quote.body.deliveryFee)).toBe(25.5);

    const { id } = await open({ deliveryRegionId: 7, deliveryFee: 1, deliveryFeeToCafe: true });
    expect(await shape(id)).toEqual({ region: 7, name: 'Нур, школа 6', fee: 25.5, toCafe: false, food: 0 });

    // Пересчёт после дозаказа цену района не трогает.
    await call('post', `/orders/${id}/items`, items()[0]).expect(201);
    expect((await shape(id)).fee).toBe(25.5);
  });

  it('без района всё как прежде', async () => {
    const { id } = await open();
    expect(await shape(id)).toMatchObject({ region: null, name: null, fee: 0, toCafe: true });
  });

  it('без телефона гостя и с районом, которого больше нет, заказ не принимается', async () => {
    expect((await open({ deliveryRegionId: 3, customerPhone: undefined }, 400)).message).toContain('phone');
    expect((await open({ deliveryRegionId: 99 }, 400)).message).toContain('district');
    expect(await fixture.prisma.order.count()).toBe(0);
  });

  it('район меняют и снимают; цену и «кому доставка» у заказа службы руками не ставят', async () => {
    const { id } = await open({ deliveryRegionId: 3 });
    const edit = (body: object, status = 200) => call('patch', `/orders/${id}/details`, body).expect(status);

    await edit({ deliveryRegionId: 7, deliveryAddress: 'Нур 1' });
    expect(await shape(id)).toEqual({ region: 7, name: 'Нур, школа 6', fee: 25.5, toCafe: false, food: 0 });

    await edit({ deliveryFee: 5 }, 400);
    await edit({ deliveryFeeToCafe: true }, 400);
    await edit({ customerPhone: '' }, 400);
    await edit({ note: 'без лука' });

    await edit({ deliveryRegionId: null });
    expect(await shape(id)).toEqual({ region: null, name: null, fee: 0, toCafe: true, food: 0 });
    await edit({ deliveryFee: 5 });
    expect((await shape(id)).fee).toBe(5);
  });

  it('еда уже у курьера или гость сам поставил точку — район не меняют', async () => {
    const { id } = await open({ deliveryRegionId: 3 });
    await fixture.prisma.delivery.create({ data: { orderId: id, status: 'ON_THE_ROAD' } });
    await call('patch', `/orders/${id}/details`, { deliveryRegionId: 7 }).expect(400);
    const guest = await open();
    await fixture.prisma.order.update({ where: { id: guest.id }, data: { deliveryLat: 41.8, deliveryLng: 59.9 } });
    await call('patch', `/orders/${guest.id}/details`, { deliveryRegionId: 7 }).expect(400);
  });

  it('перевод в «с собой» снимает район — облако отзовёт курьера; обратно в доставку можно сразу с районом', async () => {
    const { id } = await open({ deliveryRegionId: 3 });
    await call('patch', `/orders/${id}/type`, { orderType: 'TAKEAWAY' }).expect(200);
    expect(await shape(id)).toMatchObject({ region: null, name: null, fee: 0, toCafe: null });
    await call('patch', `/orders/${id}/type`, { orderType: 'DELIVERY', deliveryRegionId: 7 }).expect(200);
    expect(await shape(id)).toEqual({ region: 7, name: 'Нур, школа 6', fee: 25.5, toCafe: false, food: 0 });
  });

  it('постоянному гостю подсказывает район последнего адреса', async () => {
    await open({ deliveryRegionId: 7 });
    const hits = (await call('get', '/customers/lookup?phone=65112233').expect(200)).body;
    expect(hits).toMatchObject([{ address: 'Мир 3, дом 8', deliveryRegionId: 7 }]);
    await open({ deliveryAddress: 'Гарашсызлык 15' });
    expect((await call('get', '/customers/lookup?phone=65112233')).body).toMatchObject([{ address: 'Гарашсызлык 15', deliveryRegionId: null }]);
  });
});

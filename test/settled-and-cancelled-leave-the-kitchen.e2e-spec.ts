import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// Заказ, который закончился не на кухне.
///
/// Раздача идёт за блюдами, а не за счётом (карточка #73), и это правильно:
/// навынос оплачивают на кассе, пока еда ещё в сотейнике, и тикет не должен
/// исчезать. Но у того же правила была обратная сторона — готовое блюдо
/// закрытого заказа висело «приготовлено» до конца суток: гость расплатился
/// и ушёл, нажать «подал» уже некому. Кристалл, заказ №5 от 8 декабря.
///
/// Теперь у закрытого заказа готовая строка считается переданной сразу, а та,
/// что ещё готовится, остаётся на раздаче. У отменённого заказа строки
/// снимаются с кухни совсем.
describe('закрытый и отменённый заказ уходят с кухни сами', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let token: string;
  let kitchenToken: string;

  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    token = fixture.tokenFor(world.cashierCtx);
    kitchenToken = fixture.tokenFor(world.kitchenCtx);
  });

  const server = () => fixture.app.getHttpServer();
  const cashier = (req: request.Test) => req.set('Authorization', `Bearer ${token}`);
  const cook = (req: request.Test) => req.set('Authorization', `Bearer ${kitchenToken}`);

  const queue = async () => {
    const res = await cook(request(server()).get('/kitchen/queue')).expect(200);
    return (res.body as { id: string }[]).map((t) => t.id);
  };
  const doneIds = async () => {
    const res = await cook(request(server()).get('/kitchen/done')).expect(200);
    return (res.body as { id: string }[]).map((t) => t.id);
  };

  /// Заказ, отправленный на кухню. `lines` — сколько в нём строк.
  const cooking = async (lines = 1, orderType = 'TAKEAWAY') => {
    const created = await cashier(request(server()).post('/orders'))
      .send({
        orderType,
        ...(orderType === 'DINE_IN' ? { tableId: world.assignedTableId } : {}),
        items: Array.from({ length: lines }, () => ({
          itemType: 'DISH',
          dishId: world.dishId,
          quantity: 1,
        })),
      })
      .expect(201);
    const id = created.body.id as string;
    await cashier(request(server()).post(`/orders/${id}/send-to-kitchen`)).expect(201);
    return id;
  };

  const payInFull = async (orderId: string) => {
    await cashier(request(server()).post(`/orders/${orderId}/bill`)).expect(201);
    const { total } = await fixture.prisma.order.findUniqueOrThrow({ where: { id: orderId } });
    await cashier(request(server()).post(`/orders/${orderId}/payments`))
      .send({ type: 'CASH', amount: Number(total) })
      .expect(201);
  };

  const ready = async (itemId: string) => {
    await cook(request(server()).patch(`/kitchen/items/${itemId}/status`))
      .send({ status: 'READY' })
      .expect(200);
  };

  const items = (orderId: string) =>
    fixture.prisma.orderItem.findMany({ where: { orderId }, orderBy: { sortOrder: 'asc' } });

  it('готовое блюдо оплаченного заказа само уходит с раздачи', async () => {
    const orderId = await cooking();
    await payInFull(orderId);
    expect(await queue()).toEqual([orderId]);

    const [item] = await items(orderId);
    await ready(item.id);

    // Передавать некому: гость расплатился и ушёл.
    expect(await queue()).toEqual([]);
    const [after] = await items(orderId);
    expect(after.served).toBe(true);
    expect(after.servedAt).toBeInstanceOf(Date);

    const order = await fixture.prisma.order.findUniqueOrThrow({ where: { id: orderId } });
    expect(order.servedAt).toBeInstanceOf(Date);
    // Оплаченный счёт остаётся оплаченным.
    expect(order.orderStatus).toBe('CLOSED');
    // И тикет не исчезает в никуда: он в «Готово».
    expect(await doneIds()).toContain(orderId);
  });

  it('то, что ещё готовится, остаётся на раздаче после оплаты', async () => {
    const orderId = await cooking(2);
    await payInFull(orderId);

    const [first, second] = await items(orderId);
    await ready(first.id);

    // Вторая строка ещё в сотейнике — тикет с раздачи не ушёл.
    expect(await queue()).toEqual([orderId]);
    const mid = await items(orderId);
    expect(mid.find((i) => i.id === first.id)!.served).toBe(true);
    expect(mid.find((i) => i.id === second.id)!.served).toBe(false);
    expect(
      (await fixture.prisma.order.findUniqueOrThrow({ where: { id: orderId } })).servedAt,
    ).toBeNull();

    await ready(second.id);

    expect(await queue()).toEqual([]);
    expect((await items(orderId)).every((i) => i.served)).toBe(true);
  });

  it('оплата сама по себе блюдо поданным не делает', async () => {
    const orderId = await cooking();
    await payInFull(orderId);

    // Карточка #73: деньги — не передача. Еда ещё готовится.
    expect(await queue()).toEqual([orderId]);
    const [item] = await items(orderId);
    expect(item.served).toBe(false);
    expect(item.kitchenStatus).toBe('PENDING');
  });

  it('повар может вернуть строку назад, и раздача её примет', async () => {
    const orderId = await cooking();
    await payInFull(orderId);
    const [item] = await items(orderId);
    await ready(item.id);
    expect(await queue()).toEqual([]);

    await cook(request(server()).patch(`/kitchen/items/${item.id}/status`))
      .send({ status: 'COOKING' })
      .expect(200);

    // Блюдо переделывают — гость снова ждёт, тикет снова на раздаче.
    expect(await queue()).toEqual([orderId]);
    const [back] = await items(orderId);
    expect(back.served).toBe(false);
    expect(
      (await fixture.prisma.order.findUniqueOrThrow({ where: { id: orderId } })).servedAt,
    ).toBeNull();
  });

  it('счёт, закрытый с недоплатой, тоже снимает готовое с кухни', async () => {
    const orderId = await cooking();
    const [item] = await items(orderId);
    await ready(item.id);
    await cashier(request(server()).post(`/orders/${orderId}/bill`)).expect(201);

    await cashier(request(server()).post(`/orders/${orderId}/close`))
      .send({ writeOffReason: 'Гость ушёл не заплатив' })
      .expect(201);

    expect(await queue()).toEqual([]);
    expect((await items(orderId))[0].served).toBe(true);
  });

  it('отмена снимает строки с кухни', async () => {
    const orderId = await cooking(2);
    const [first] = await items(orderId);
    await ready(first.id);

    await cashier(request(server()).post(`/orders/${orderId}/cancel`))
      .send({ reason: 'Гость ушёл' })
      .expect(201);

    expect(await queue()).toEqual([]);
    const after = await items(orderId);
    expect(after.map((i) => i.kitchenStatus)).toEqual(['CANCELLED', 'CANCELLED']);
    // Позиции счёта не аннулируются: отмену записывает сам заказ.
    expect(after.every((i) => i.cancelledAt === null)).toBe(true);
  });
});

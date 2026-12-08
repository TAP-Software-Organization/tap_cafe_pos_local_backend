import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// Обслуживание — такая же услуга, как VIP-комната.
///
/// Процент за обслуживание был отдельным понятием: число на филиале, своя
/// колонка в заказе, свой расчёт рядом с расчётом услуг и своя строка в
/// чеке. При этом он и есть услуга — «за то, что вас обслужили», — просто
/// заведённая мимо справочника, где уже живут пробковый сбор и «минус 20%
/// персоналу». Здесь проверяется, что справочника теперь достаточно.
describe('обслуживание живёт в справочнике услуг', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let cashier: string;

  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    cashier = fixture.tokenFor(world.cashierCtx);
  });

  const server = () => fixture.app.getHttpServer();

  /// Автоуслуга филиала: без зала — значит на все столы.
  const serviceOf = (over: Record<string, unknown> = {}) =>
    fixture.prisma.serviceCharge.create({
      data: {
        branchId: world.branchId,
        name: 'Service',
        nameRu: 'Обслуживание',
        direction: 'CHARGE',
        chargeType: 'PERCENT',
        amount: '10',
        isAuto: true,
        ...over,
      },
    });

  const dineIn = (over: Record<string, unknown> = {}) =>
    request(server())
      .post('/orders')
      .set('Authorization', `Bearer ${cashier}`)
      .send({
        orderType: 'DINE_IN',
        tableId: world.assignedTableId,
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
        ...over,
      });

  it('встаёт на заказ за столом сама, без кассира', async () => {
    await serviceOf();

    const res = await dineIn().expect(201);

    expect(res.body.serviceCharges).toHaveLength(1);
    expect(res.body.serviceCharges[0].nameRuSnapshot).toBe('Обслуживание');
    // Десять процентов от еды, деньгами — и они в сумме заказа.
    const food = Number(res.body.subtotal);
    expect(Number(res.body.serviceCharges[0].total)).toBeCloseTo(food * 0.1, 2);
    expect(Number(res.body.total)).toBeCloseTo(food * 1.1, 2);
  });

  it('навынос ею не облагается: там никто не ухаживал', async () => {
    await serviceOf();

    const res = await request(server())
      .post('/orders')
      .set('Authorization', `Bearer ${cashier}`)
      .send({
        orderType: 'TAKEAWAY',
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
      })
      .expect(201);

    expect(res.body.serviceCharges).toEqual([]);
    expect(Number(res.body.total)).toBeCloseTo(Number(res.body.subtotal), 2);
  });

  it('услуга чужого зала на этот стол не встаёт', async () => {
    const otherHall = await fixture.prisma.hall.create({
      data: { branchId: world.branchId, name: 'Веранда' },
    });
    await serviceOf({ hallId: otherHall.id });

    const res = await dineIn().expect(201);

    expect(res.body.serviceCharges).toEqual([]);
  });

  it('дозаказ не приносит вторые проценты', async () => {
    await serviceOf();
    const first = await dineIn().expect(201);

    // Тот же стол ещё раз — это второй заход, а не второй заказ.
    await dineIn().expect(201);

    const after = await request(server())
      .get(`/orders/${first.body.id}`)
      .set('Authorization', `Bearer ${cashier}`)
      .expect(200);
    expect(after.body.serviceCharges).toHaveLength(1);
  });

  it('услуга своего стола встаёт, услуга чужого — нет', async () => {
    // Зал — это «вся веранда с обслуживанием», стол — «вот эта кабинка
    // стоит денег». Раньше второе изображали залом из одного стола.
    await serviceOf({ tableId: world.assignedTableId, nameRu: 'Кабинка' });
    await serviceOf({ tableId: world.otherTableId, nameRu: 'Чужая кабинка' });

    const res = await dineIn().expect(201);

    expect(res.body.serviceCharges).toHaveLength(1);
    expect(res.body.serviceCharges[0].nameRuSnapshot).toBe('Кабинка');
  });

  it('правка цены с кассы не снимает услугу со стола', async () => {
    // 8 дек, Lounge Bar: касса правила «кабину» без места в запросе, а бокс
    // принимал неприсланный tableId за null — услуга вставала на все столы.
    const row = await serviceOf({ tableId: world.assignedTableId, nameRu: 'Кабинка' });

    await request(server())
      .patch(`/settings/service-charges/${row.id}`)
      .set('Authorization', `Bearer ${cashier}`)
      .send({ name: 'Kabina', amount: 50, chargeType: 'FIXED', isAuto: false })
      .expect(200);

    const after = await fixture.prisma.serviceCharge.findUniqueOrThrow({ where: { id: row.id } });
    expect(after.tableId).toBe(world.assignedTableId);
    expect(after.name).toBe('Kabina');

    // А явный null по-прежнему снимает место.
    await request(server())
      .patch(`/settings/service-charges/${row.id}`)
      .set('Authorization', `Bearer ${cashier}`)
      .send({ tableId: null })
      .expect(200);
    const cleared = await fixture.prisma.serviceCharge.findUniqueOrThrow({ where: { id: row.id } });
    expect(cleared.tableId).toBeNull();
  });

  it('котировка называет ту же сумму, что и заказ', async () => {
    await serviceOf();

    const quote = await request(server())
      .post('/orders/quote')
      .set('Authorization', `Bearer ${cashier}`)
      .send({
        orderType: 'DINE_IN',
        tableId: world.assignedTableId,
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
      })
      .expect(201);

    const order = await dineIn().expect(201);
    // Числом, а не строкой: котировка отдаёт «11», заказ — «11.00», и это
    // две записи одной суммы.
    expect(Number(quote.body.total)).toBeCloseTo(Number(order.body.total), 2);
    expect(Number(quote.body.serviceCharge)).toBeGreaterThan(0);
  });

  it('обычную услугу кассир снимает, автоуслугу — нет', async () => {
    const auto = await serviceOf();
    const order = await dineIn().expect(201);
    const row = order.body.serviceCharges[0];
    expect(row.serviceChargeId).toBe(auto.id);

    await request(server())
      .delete(`/orders/${order.body.id}/service-charges/${row.id}`)
      .set('Authorization', `Bearer ${cashier}`)
      .expect(403);
  });

  it('у кого право есть — снимает', async () => {
    await serviceOf();
    const order = await dineIn().expect(201);
    const row = order.body.serviceCharges[0];

    await grantWaive();

    const after = await request(server())
      .delete(`/orders/${order.body.id}/service-charges/${row.id}`)
      .set('Authorization', `Bearer ${cashier}`)
      .expect(200);
    expect(after.body.serviceCharges).toEqual([]);
    expect(Number(after.body.total)).toBeCloseTo(Number(after.body.subtotal), 2);
  });

  it('сводка считает обслуживание, а не показывает ноль', async () => {
    await serviceOf();
    const order = await dineIn().expect(201);

    // Закрываем заказ: сводка считает только закрытые.
    await fixture.prisma.order.update({
      where: { id: order.body.id },
      data: { orderStatus: 'CLOSED', closedAt: new Date() },
    });

    await grant('reports.view');
    const res = await request(server())
      .get('/reports/summary?period=today')
      .set('Authorization', `Bearer ${cashier}`)
      .expect(200);

    // Десять процентов от еды — та же сумма, что на заказе.
    // Деньги сводки лежат в `money`, а не в корне ответа.
    expect(Number(res.body.money.serviceCharge)).toBeCloseTo(
      Number(order.body.serviceCharges[0].total),
      2,
    );
  });

  it('услуга-скидка идёт к скидкам, а не против обслуживания', async () => {
    await serviceOf({ direction: 'DISCOUNT', nameRu: 'Персонал' });
    const order = await dineIn().expect(201);
    await fixture.prisma.order.update({
      where: { id: order.body.id },
      data: { orderStatus: 'CLOSED', closedAt: new Date() },
    });

    await grant('reports.view');
    const res = await request(server())
      .get('/reports/summary?period=today')
      .set('Authorization', `Bearer ${cashier}`)
      .expect(200);

    expect(Number(res.body.money.serviceCharge)).toBe(0);
    expect(Number(res.body.money.discounts)).toBeGreaterThan(0);
  });

  it('кассир переставляет птички: снятое уходит, отмеченное встаёт', async () => {
    const auto = await serviceOf();
    const vip = await serviceOf({
      nameRu: 'VIP-комната',
      chargeType: 'FIXED',
      amount: '50',
      isAuto: false,
    });
    const order = await dineIn().expect(201);
    expect(order.body.serviceCharges).toHaveLength(1);

    await grantWaive();

    // Обслуживание сняли, VIP поставили — одной операцией.
    const after = await request(server())
      .put(`/orders/${order.body.id}/service-charges`)
      .set('Authorization', `Bearer ${cashier}`)
      .send({ serviceChargeIds: [vip.id], note: 'Банкет по договору' })
      .expect(200);

    expect(after.body.serviceCharges).toHaveLength(1);
    expect(after.body.serviceCharges[0].serviceChargeId).toBe(vip.id);
    expect(after.body.serviceNote).toBe('Банкет по договору');
    // Снятая автоуслуга больше не в сумме.
    expect(Number(after.body.total)).toBeCloseTo(Number(after.body.subtotal) + 50, 2);
    expect(auto.id).toBeTruthy();
  });

  it('без права птичку с автоуслуги не снять, и заказ не тронут', async () => {
    await serviceOf();
    const order = await dineIn().expect(201);

    const refusal = await request(server())
      .put(`/orders/${order.body.id}/service-charges`)
      .set('Authorization', `Bearer ${cashier}`)
      .send({ serviceChargeIds: [], note: 'просто так' })
      .expect(403);

    // Отказ называет услугу: кассир снимает птички с нескольких сразу, и
    // «эту услугу» не говорит ему, какую птичку вернуть на место.
    expect(refusal.body.message).toContain('Обслуживание');

    // Ни одной записи: половина переставленных птичек хуже, чем ни одной.
    const after = await request(server())
      .get(`/orders/${order.body.id}`)
      .set('Authorization', `Bearer ${cashier}`)
      .expect(200);
    expect(after.body.serviceCharges).toHaveLength(1);
    expect(after.body.serviceNote).toBeNull();
  });

  it('право, выданное лично кассиру, работает без права у роли', async () => {
    // В «Сотрудниках» право выдают человеку, а не цеху. Если бы коробка
    // спрашивала только роль, выданное там не действовало бы.
    const auto = await serviceOf();
    const order = await dineIn().expect(201);

    await grantToPerson('orders.waive_service');

    const after = await request(server())
      .put(`/orders/${order.body.id}/service-charges`)
      .set('Authorization', `Bearer ${cashier}`)
      .send({ serviceChargeIds: [], note: 'Гостю принесли не то' })
      .expect(200);

    expect(after.body.serviceCharges).toEqual([]);
    expect(after.body.serviceNote).toBe('Гостю принесли не то');
    expect(auto.id).toBeTruthy();
  });

  it('личный запрет сильнее права роли', async () => {
    // Обратная сторона того же: кассирскому цеху право выдали, а этому
    // кассиру — отобрали.
    await serviceOf();
    const order = await dineIn().expect(201);
    await grantWaive();
    const permission = await fixture.prisma.permission.findUniqueOrThrow({
      where: { name: 'orders.waive_service' },
    });
    await fixture.prisma.userPermissionOverride.create({
      data: {
        userId: world.cashierCtx.userId,
        branchId: world.branchId,
        permissionId: permission.id,
        isGranted: false,
        grantedBy: world.cashierCtx.userId,
      },
    });

    await request(server())
      .put(`/orders/${order.body.id}/service-charges`)
      .set('Authorization', `Bearer ${cashier}`)
      .send({ serviceChargeIds: [] })
      .expect(403);
  });

  it('уже стоящая услуга сохраняет свой снимок цены', async () => {
    const auto = await serviceOf();
    const order = await dineIn().expect(201);
    const before = order.body.serviceCharges[0];

    // Цена в справочнике выросла, а на заказе должна остаться прежней.
    await fixture.prisma.serviceCharge.update({
      where: { id: auto.id },
      data: { amount: '25' },
    });

    const after = await request(server())
      .put(`/orders/${order.body.id}/service-charges`)
      .set('Authorization', `Bearer ${cashier}`)
      .send({ serviceChargeIds: [auto.id] })
      .expect(200);

    expect(after.body.serviceCharges[0].id).toBe(before.id);
    expect(Number(after.body.serviceCharges[0].amount)).toBe(10);
  });

  /// Выдать роли кассира право снимать автоуслуги.
  const grantWaive = () => grant('orders.waive_service');

  /// Выдать право лично этому человеку, минуя роль, — так его и выдают в
  /// «Сотрудниках»: не всему кассирскому цеху, а тому кассиру, которому
  /// доверяют.
  async function grantToPerson(name: string) {
    const permission = await fixture.prisma.permission.upsert({
      where: { name },
      update: {},
      create: { name, groupName: name.split('.')[0] },
    });
    await fixture.prisma.userPermissionOverride.create({
      data: {
        userId: world.cashierCtx.userId,
        branchId: world.branchId,
        permissionId: permission.id,
        isGranted: true,
        grantedBy: world.cashierCtx.userId,
      },
    });
  }

  /// Фикстура раздаёт кассиру не все права — отчёты, например, ему там не
  /// нужны. Выдаём точечно тому тесту, которому надо.
  async function grant(name: string) {
    const permission = await fixture.prisma.permission.upsert({
      where: { name },
      update: {},
      create: { name, groupName: name.split('.')[0] },
    });
    await fixture.prisma.rolePermission.create({
      data: { roleId: world.cashierCtx.roleId, permissionId: permission.id },
    });
  }
});

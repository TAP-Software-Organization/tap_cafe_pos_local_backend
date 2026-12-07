import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// «По закупочной» и «В долг» (Lounge Bar, 6 Dec 2026).
///
/// The world's milk costs 1000 for 1 000 000 ml. The latte's card is set to
/// 2000 ml, so one latte costs the cafe 2.00 and sells for 10.
describe('по закупочной и в долг', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let cashier: string;

  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    cashier = fixture.tokenFor(world.cashierCtx);
    await fixture.prisma.stockRecipeLine.updateMany({
      where: { ownerKind: 'DISH', ownerId: world.dishId },
      data: { grossQty: 2000 },
    });
  });

  const server = () => fixture.app.getHttpServer();
  const as = (token = cashier) => ({ Authorization: `Bearer ${token}` });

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

  const twoLattes = () =>
    request(server())
      .post('/orders')
      .set(as())
      .send({
        orderType: 'DINE_IN',
        tableId: world.assignedTableId,
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 2 }],
      })
      .expect(201);

  const atCostService = () =>
    fixture.prisma.serviceCharge.create({
      data: {
        branchId: world.branchId,
        name: 'At cost',
        nameRu: 'По закупочной',
        direction: 'DISCOUNT',
        chargeType: 'FIXED',
        amount: 0,
        atCost: true,
      },
    });

  describe('по закупочной', () => {
    it('без права orders.cost_price — 403, и счёт прежний', async () => {
      const service = await atCostService();
      const order = await twoLattes();

      await request(server())
        .post(`/orders/${order.body.id}/service-charges`)
        .set(as())
        .send({ serviceChargeId: service.id })
        .expect(403);
      await request(server()).get(`/orders/${order.body.id}/cost`).set(as()).expect(403);

      const after = await request(server()).get(`/orders/${order.body.id}`).set(as()).expect(200);
      expect(Number(after.body.total)).toBe(20);
    });

    it('с правом заказ стоит себестоимость, прочие услуги — ноль', async () => {
      await grant('orders.cost_price');
      // An auto service on the table: 10% would make the bill 22.
      await fixture.prisma.serviceCharge.create({
        data: {
          branchId: world.branchId,
          name: 'Service',
          direction: 'CHARGE',
          chargeType: 'PERCENT',
          amount: 10,
          isAuto: true,
        },
      });
      // An at-cost service marked auto still never puts itself on.
      const service = await atCostService();
      await fixture.prisma.serviceCharge.update({ where: { id: service.id }, data: { isAuto: true } });

      const order = await twoLattes();
      expect(Number(order.body.total)).toBe(22);
      expect(order.body.serviceCharges).toHaveLength(1);

      const cost = await request(server()).get(`/orders/${order.body.id}/cost`).set(as()).expect(200);
      expect(cost.body).toEqual({ cost: '4.00', unpriced: [] });

      const priced = await request(server())
        .post(`/orders/${order.body.id}/service-charges`)
        .set(as())
        .send({ serviceChargeId: service.id })
        .expect(201);
      expect(Number(priced.body.total)).toBe(4);
      const line = priced.body.serviceCharges.find((s: { atCost: boolean }) => s.atCost);
      expect(line.direction).toBe('DISCOUNT');
      expect(Number(line.total)).toBe(16);
      const other = priced.body.serviceCharges.find((s: { atCost: boolean }) => !s.atCost);
      expect(Number(other.total)).toBe(0);

      // A third latte: the bill follows the cost, not the menu price.
      const more = await request(server())
        .post(`/orders/${order.body.id}/items`)
        .set(as())
        .send({ itemType: 'DISH', dishId: world.dishId, quantity: 1 });
      expect([200, 201]).toContain(more.status);
      const grown = await request(server()).get(`/orders/${order.body.id}`).set(as()).expect(200);
      expect(Number(grown.body.total)).toBe(6);

      // The report counts it on its own line once the bill is paid.
      await request(server())
        .post(`/orders/${order.body.id}/payments`)
        .set(as())
        .send({ type: 'CASH', amount: 6 })
        .expect(201);
      await grant('reports.view');
      const report = await request(server()).get('/reports/summary?period=today').set(as()).expect(200);
      expect(report.body.money.atCost).toEqual({ orders: 1, discount: '24.00' });
    });

    it('снять «По закупочной» без права нельзя', async () => {
      await grant('orders.cost_price');
      const service = await atCostService();
      const order = await twoLattes();
      const priced = await request(server())
        .post(`/orders/${order.body.id}/service-charges`)
        .set(as())
        .send({ serviceChargeId: service.id })
        .expect(201);

      // Take the right away again.
      const permission = await fixture.prisma.permission.findUniqueOrThrow({
        where: { name: 'orders.cost_price' },
      });
      await fixture.prisma.rolePermission.deleteMany({ where: { permissionId: permission.id } });

      const row = priced.body.serviceCharges[0];
      await request(server())
        .delete(`/orders/${order.body.id}/service-charges/${row.id}`)
        .set(as())
        .expect(403);
      await request(server())
        .put(`/orders/${order.body.id}/service-charges`)
        .set(as())
        .send({ serviceChargeIds: [] })
        .expect(403);
    });
  });

  describe('в долг', () => {
    it('без права orders.debt — 403', async () => {
      const order = await twoLattes();
      await request(server())
        .post(`/orders/${order.body.id}/debt`)
        .set(as())
        .send({ debtorKind: 'STAFF', debtorId: world.waiterId })
        .expect(403);
    });

    it('заказ закрывается в долг на сотрудника и гасится в смене', async () => {
      await grant('orders.debt');
      const order = await twoLattes();

      const pickers = await request(server()).get('/debts/debtors?q=wait').set(as()).expect(200);
      expect(pickers.body.staff.map((s: { id: string }) => s.id)).toContain(world.waiterId);

      const res = await request(server())
        .post(`/orders/${order.body.id}/debt`)
        .set(as())
        .send({ debtorKind: 'STAFF', debtorId: world.waiterId, note: 'до зарплаты' })
        .expect(201);
      expect(res.body.order.orderStatus).toBe('CLOSED');
      expect(res.body.order.paidAt).toBeNull();
      expect(res.body.debt).toMatchObject({
        debtorKind: 'STAFF',
        debtorName: 'Waiter',
        amount: '20.00',
        remaining: '20.00',
      });
      // The food is gone: the sale came off the shelf.
      const moved = await fixture.prisma.stockMovement.count({
        where: { reason: 'SALE', productId: world.productId },
      });
      expect(moved).toBeGreaterThan(0);

      // Twice is refused: the order is closed.
      await request(server())
        .post(`/orders/${order.body.id}/debt`)
        .set(as())
        .send({ debtorKind: 'STAFF', debtorId: world.waiterId })
        .expect(400);

      const debtId = res.body.debt.id;
      await request(server())
        .post(`/debts/${debtId}/payments`)
        .set(as())
        .send({ type: 'CASH', amount: 25 })
        .expect(400);
      const part = await request(server())
        .post(`/debts/${debtId}/payments`)
        .set(as())
        .send({ type: 'CASH', amount: 15 })
        .expect(201);
      expect(part.body.remaining).toBe('5.00');
      expect(part.body.closedAt).toBeNull();
      expect(part.body.payments[0].shiftId).toBe(world.shiftId);

      const rest = await request(server())
        .post(`/debts/${debtId}/payments`)
        .set(as())
        .send({ type: 'CARD', amount: 5 })
        .expect(201);
      expect(rest.body.remaining).toBe('0.00');
      expect(rest.body.closedAt).not.toBeNull();

      const shift = await request(server()).get('/shifts/current').set(as()).expect(200);
      expect(shift.body.debtRepaidCash).toBe('15.00');
      expect(shift.body.debtRepaidCard).toBe('5.00');

      const open = await request(server()).get('/debts').set(as()).expect(200);
      expect(open.body.debts).toHaveLength(0);
      const all = await request(server()).get('/debts?status=all').set(as()).expect(200);
      expect(all.body.debts).toHaveLength(1);
    });

    it('новый клиент заводится в базу вместе с долгом', async () => {
      await grant('orders.debt');
      const order = await twoLattes();
      // Half paid now, the rest owed.
      await request(server())
        .post(`/orders/${order.body.id}/payments`)
        .set(as())
        .send({ type: 'CASH', amount: 8 })
        .expect(201);

      const res = await request(server())
        .post(`/orders/${order.body.id}/debt`)
        .set(as())
        .send({ debtorKind: 'CUSTOMER', newCustomer: { fullName: 'Мерген', phone: '+99365000001' } })
        .expect(201);
      expect(res.body.debt.amount).toBe('12.00');

      const customer = await fixture.prisma.customer.findFirstOrThrow({
        where: { branchId: world.branchId, phone: '+99365000001' },
      });
      expect(res.body.debt.debtorId).toBe(customer.id);

      const found = await request(server()).get('/debts?q=Мерген').set(as()).expect(200);
      expect(found.body.totalOwed).toBe('12.00');
    });

    it('доставка уходит в долг без платы за доставку — она курьеру', async () => {
      await grant('orders.debt');
      const order = await twoLattes();
      // Two lattes for 20 plus a 5 delivery fee: the guest owes the cafe 20.
      await fixture.prisma.order.update({
        where: { id: order.body.id },
        data: { orderType: 'DELIVERY', tableId: null, deliveryFee: 5, total: 25 },
      });
      const res = await request(server())
        .post(`/orders/${order.body.id}/debt`)
        .set(as())
        .send({ debtorKind: 'CUSTOMER', newCustomer: { fullName: 'Довлет', phone: '+99365000002' } })
        .expect(201);
      expect(res.body.order.orderStatus).toBe('CLOSED');
      expect(res.body.debt.amount).toBe('20.00');
    });

    it('погашение без открытой смены — 400', async () => {
      await grant('orders.debt');
      const order = await twoLattes();
      const res = await request(server())
        .post(`/orders/${order.body.id}/debt`)
        .set(as())
        .send({ debtorKind: 'STAFF', debtorId: world.waiterId })
        .expect(201);
      await fixture.prisma.shift.update({
        where: { id: world.shiftId },
        data: { status: 'CLOSED', closedAt: new Date() },
      });
      await request(server())
        .post(`/debts/${res.body.debt.id}/payments`)
        .set(as())
        .send({ type: 'CASH', amount: 5 })
        .expect(400);
    });
  });
});

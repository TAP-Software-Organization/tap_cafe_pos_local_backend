import request from 'supertest';
import { AutoPrintService } from '../src/modules/kitchen/auto-print.service';
import { AppFixture } from './app-fixture';
import { FakePrinter } from './fake-printer';
import { TestWorld, buildWorld } from './seed-fixture';

/// «Персонал», услуги заказов без стола и пересадка между столом и видами
/// заказа (8 дек 2026).
///
/// В старой системе кафе еду сотрудникам и знакомым пробивали отдельным
/// разделом и в конце дня смотрели отдельно. Здесь это вид заказа STAFF: без
/// стола, платится как обычный. Услугу теперь можно повесить и на «С собой»,
/// «Доставку», «Персонал», а заказ — пересадить со стола в любой из них и
/// обратно, в том числе за занятый стол отделённым счётом.
describe('«Персонал», услуги без стола и пересадка', () => {
  const fixture = new AppFixture();
  const printer = new FakePrinter();
  let world: TestWorld;
  let cashier: string;

  beforeAll(async () => {
    await fixture.start();
    await printer.start();
  });
  afterAll(async () => {
    await printer.stop();
    await fixture.stop();
  });

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    cashier = fixture.tokenFor(world.cashierCtx);
    printer.received.length = 0;
  });

  const server = () => fixture.app.getHttpServer();
  const as = <T extends request.Test>(t: T) => t.set('Authorization', `Bearer ${cashier}`);

  const open = async (orderType: string, extra: Record<string, unknown> = {}) => {
    const res = await as(request(server()).post('/orders'))
      .send({
        orderType,
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
        ...extra,
      })
      .expect(201);
    return res.body as {
      id: string;
      orderNumber: number;
      subtotal: string;
      total: string;
      serviceCharges: { nameSnapshot: string; serviceChargeId: string | null }[];
    };
  };

  const service = (name: string, over: Record<string, unknown> = {}) =>
    fixture.prisma.serviceCharge.create({
      data: {
        branchId: world.branchId,
        name,
        direction: 'CHARGE',
        chargeType: 'FIXED',
        amount: '5',
        isAuto: true,
        ...over,
      },
    });

  const names = (order: { serviceCharges: { nameSnapshot: string }[] }) =>
    order.serviceCharges.map((s) => s.nameSnapshot).sort();

  const move = (orderId: string, tableId: string) =>
    as(request(server()).patch(`/orders/${orderId}/table`)).send({ tableId });
  const retype = (orderId: string, body: Record<string, unknown>) =>
    as(request(server()).patch(`/orders/${orderId}/type`)).send(body);

  describe('заказ «Персонал»', () => {
    it('пробивается без стола, с именем, кому он', async () => {
      const order = await open('STAFF', { customerName: 'Мерген, повар', note: 'обед' });

      const row = await fixture.prisma.order.findUniqueOrThrow({ where: { id: order.id } });
      expect(row.orderType).toBe('STAFF');
      expect(row.tableId).toBeNull();
      expect(row.customerName).toBe('Мерген, повар');
    });

    it('стол ему не нужен и не занимается', async () => {
      const order = await open('STAFF', { tableId: world.assignedTableId });

      const row = await fixture.prisma.order.findUniqueOrThrow({ where: { id: order.id } });
      expect(row.tableId).toBeNull();
    });

    it('свой раздел: фильтр списка и счётчик на карточке', async () => {
      await open('STAFF');
      await open('TAKEAWAY');

      const list = await as(request(server()).get('/orders?orderType=STAFF')).expect(200);
      const rows = (list.body.data ?? list.body.items ?? list.body) as { orderType: string }[];
      expect(rows.length).toBe(1);
      expect(rows[0].orderType).toBe('STAFF');

      const counts = await as(request(server()).get('/orders/counts')).expect(200);
      expect(counts.body.STAFF.active).toBe(1);
      expect(counts.body.TAKEAWAY.active).toBe(1);
    });

    it('котировка знает «Персонал»', async () => {
      await service('Staff meal', { direction: 'DISCOUNT', chargeType: 'PERCENT', amount: '20', orderType: 'STAFF' });

      const res = await as(request(server()).post('/orders/quote'))
        .send({ orderType: 'STAFF', items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }] })
        .expect(201);
      const order = await open('STAFF');

      expect(Number(res.body.total)).toBeCloseTo(Number(order.total), 2);
      expect(Number(order.total)).toBeCloseTo(Number(order.subtotal) * 0.8, 2);
    });
  });

  describe('услуга для заказа без стола', () => {
    it('встаёт на свой вид заказа и ни на какой другой', async () => {
      await service('Packing', { orderType: 'TAKEAWAY' });
      await service('Table service', { chargeType: 'PERCENT', amount: '10' });

      expect(names(await open('TAKEAWAY'))).toEqual(['Packing']);
      expect(names(await open('DELIVERY', { deliveryAddress: 'Мир 3' }))).toEqual([]);
      expect(names(await open('STAFF'))).toEqual([]);
      expect(names(await open('DINE_IN', { tableId: world.assignedTableId }))).toEqual(['Table service']);
    });

    it('зал и стол у такой строки не читаются', async () => {
      const table = await fixture.prisma.diningTable.findUniqueOrThrow({ where: { id: world.assignedTableId } });
      await service('Delivery box', { orderType: 'DELIVERY', hallId: table.hallId });

      expect(names(await open('DINE_IN', { tableId: world.assignedTableId }))).toEqual([]);
      expect(names(await open('DELIVERY', { deliveryAddress: 'Мир 3' }))).toEqual(['Delivery box']);
    });
  });

  describe('пересадка', () => {
    it('«С собой» за стол: упаковка уходит, обслуживание стола встаёт', async () => {
      await service('Packing', { orderType: 'TAKEAWAY' });
      await service('Table service', { chargeType: 'PERCENT', amount: '10' });
      const order = await open('TAKEAWAY');

      const res = await move(order.id, world.otherTableId).expect(200);

      expect(res.body.orderType).toBe('DINE_IN');
      expect(names(res.body)).toEqual(['Table service']);
      expect(Number(res.body.total)).toBeCloseTo(Number(res.body.subtotal) * 1.1, 2);
    });

    it('со стола в «Персонал»: стол свободен, услуги — персонала', async () => {
      await service('Table service', { chargeType: 'PERCENT', amount: '10' });
      await service('Staff meal', { direction: 'DISCOUNT', chargeType: 'PERCENT', amount: '20', orderType: 'STAFF' });
      const order = await open('DINE_IN', { tableId: world.assignedTableId });

      const res = await retype(order.id, { orderType: 'STAFF' }).expect(200);

      expect(res.body.orderType).toBe('STAFF');
      expect(res.body.tableId).toBeNull();
      expect(names(res.body)).toEqual(['Staff meal']);
      const table = await fixture.prisma.diningTable.findUniqueOrThrow({ where: { id: world.assignedTableId } });
      expect(table.status).toBe('FREE');
    });

    it('доставка за стол: поездка уходит из счёта', async () => {
      const order = await open('DELIVERY', { deliveryAddress: 'Мир 3', deliveryFee: 15 });
      expect(Number(order.total)).toBeGreaterThan(Number(order.subtotal));

      const res = await move(order.id, world.assignedTableId).expect(200);

      expect(Number(res.body.deliveryFee)).toBe(0);
      expect(Number(res.body.total)).toBeCloseTo(Number(res.body.subtotal), 2);
    });

    it('со стола в доставку — с адресом, без него нет', async () => {
      const order = await open('DINE_IN', { tableId: world.assignedTableId });

      await retype(order.id, { orderType: 'DELIVERY' }).expect(400);
      const res = await retype(order.id, { orderType: 'DELIVERY', deliveryAddress: 'Мир 3' }).expect(200);

      expect(res.body.orderType).toBe('DELIVERY');
      expect(res.body.deliveryAddress).toBe('Мир 3');
    });

    it('за занятый стол — отделённым счётом рядом с тем, что там есть', async () => {
      const there = await open('DINE_IN', { tableId: world.assignedTableId });
      const staff = await open('STAFF');

      const res = await move(staff.id, world.assignedTableId).expect(200);

      expect(res.body.tableId).toBe(world.assignedTableId);
      expect(res.body.splitFromOrderId).toBe(there.id);
      // Дозаказ официанта по-прежнему идёт в основной счёт.
      const active = await as(request(server()).get(`/orders/active?tableId=${world.assignedTableId}`)).expect(200);
      expect(active.body.order.id).toBe(there.id);
    });

    it('отделённый счёт, пересаженный за свободный стол, становится основным', async () => {
      await open('DINE_IN', { tableId: world.assignedTableId });
      const staff = await open('STAFF');
      await move(staff.id, world.assignedTableId).expect(200);

      const res = await move(staff.id, world.otherTableId).expect(200);

      expect(res.body.splitFromOrderId).toBeNull();
    });

    it('услуга, поставленная кассиром руками, едет с заказом', async () => {
      const vip = await service('Corkage', { isAuto: false });
      const order = await open('DINE_IN', { tableId: world.assignedTableId });
      await as(request(server()).post(`/orders/${order.id}/service-charges`))
        .send({ serviceChargeId: vip.id })
        .expect((r) => expect([200, 201]).toContain(r.status));

      const res = await retype(order.id, { orderType: 'TAKEAWAY' }).expect(200);

      expect(names(res.body)).toEqual(['Corkage']);
    });

    it('снятая кассиром услуга, подходящая обоим столам, от пересадки не возвращается', async () => {
      const svc = await service('Table service', { chargeType: 'PERCENT', amount: '10' });
      const order = await open('DINE_IN', { tableId: world.assignedTableId });
      await fixture.prisma.orderServiceCharge.deleteMany({
        where: { orderId: order.id, serviceChargeId: svc.id },
      });

      const res = await move(order.id, world.otherTableId).expect(200);

      expect(names(res.body)).toEqual([]);
    });

    it('оплаченный заказ без стола за стол не садится — сперва вернуть деньги', async () => {
      const order = await open('TAKEAWAY');
      await fixture.prisma.order.update({ where: { id: order.id }, data: { amountPaid: 1 } });

      const res = await move(order.id, world.assignedTableId).expect(400);
      expect(res.body.message).toContain('paid');
    });

    it('кухне говорят, что еда со стола теперь «с собой»', async () => {
      await fixture.prisma.kitchenStation.update({
        where: { id: world.stationId },
        data: { printerIp: '127.0.0.1', printerPort: printer.port },
      });
      const order = await open('DINE_IN', { tableId: world.assignedTableId });
      await fixture.app.get(AutoPrintService).flush(order.id);
      printer.received.length = 0;

      await retype(order.id, { orderType: 'TAKEAWAY' }).expect(200);

      expect(printer.printedText).toContain('TAKEAWAY');
    });

    it('«с собой» в «Персонал» кухне не печатается: еда и так без стола', async () => {
      await fixture.prisma.kitchenStation.update({
        where: { id: world.stationId },
        data: { printerIp: '127.0.0.1', printerPort: printer.port },
      });
      const order = await open('TAKEAWAY');
      await fixture.app.get(AutoPrintService).flush(order.id);
      printer.received.length = 0;

      await retype(order.id, { orderType: 'STAFF' }).expect(200);

      expect(printer.received).toHaveLength(0);
    });
  });
});

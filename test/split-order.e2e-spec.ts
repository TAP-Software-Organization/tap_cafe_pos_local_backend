import request from 'supertest';
import { AutoPrintService } from '../src/modules/kitchen/auto-print.service';
import { AppFixture } from './app-fixture';
import { FakePrinter } from './fake-printer';
import { TestWorld, buildWorld } from './seed-fixture';

/// Кассир не закрыл заказ ушедших гостей, а новые за тем же столом
/// дозаказали поверх него. Часть заказа выносится в свой заказ — со своим
/// номером и своим счётом, без новой бумаги на кухне.
describe('splitting an order in two', () => {
  const fixture = new AppFixture();
  const printer = new FakePrinter();
  let world: TestWorld;
  let token: string;
  let autoPrint: AutoPrintService;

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
    token = fixture.tokenFor(world.cashierCtx);
    autoPrint = fixture.app.get(AutoPrintService);
    printer.received.length = 0;
  });

  const server = () => fixture.app.getHttpServer();
  const auth = (r: request.Test) => r.set('Authorization', `Bearer ${token}`);

  /// Две компании за одним столом: первый заход — два блюда, второй — одно.
  const twoParties = async () => {
    const first = await auth(request(server()).post('/orders'))
      .send({
        orderType: 'DINE_IN',
        tableId: world.assignedTableId,
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 2 }],
      })
      .expect(201);
    await auth(request(server()).post('/orders'))
      .send({
        orderType: 'DINE_IN',
        tableId: world.assignedTableId,
        items: [{ itemType: 'DISH', dishId: world.altDishId, quantity: 1 }],
      })
      .expect(201);
    const order = await fixture.prisma.order.findUniqueOrThrow({
      where: { id: first.body.id },
      include: { items: { orderBy: { roundNumber: 'asc' } } },
    });
    const [old, fresh] = order.items;
    return { order, old, fresh };
  };

  const split = (orderId: string, body: object) =>
    auth(request(server()).post(`/orders/${orderId}/split`)).send(body);

  const load = (id: string) =>
    fixture.prisma.order.findUniqueOrThrow({
      where: { id },
      include: { items: true, serviceCharges: true },
    });

  it('takes a whole round out into a new bill at the same table', async () => {
    const { order, old } = await twoParties();

    const res = await split(order.id, {
      lines: [{ itemId: old.id, quantity: 2 }],
    }).expect(201);

    const source = await load(order.id);
    const created = await load(res.body.split.id);
    expect(created.id).not.toBe(order.id);
    expect(created.orderNumber).not.toBe(order.orderNumber);
    // Lounge Bar, 7 Dec 2026: the split-off bill stays at the table, beside
    // the main one, marked as split off it.
    expect(created.tableId).toBe(world.assignedTableId);
    expect(created.splitFromOrderId).toBe(order.id);
    expect(created.note).not.toContain('Без стола');
    expect(created.orderType).toBe('DINE_IN');
    expect(created.note).toContain(`№${order.orderNumber}`);
    // The line itself moved, with its id.
    expect(created.items.map((i) => i.id)).toEqual([old.id]);
    expect(source.items).toHaveLength(1);
    expect(Number(created.total)).toBe(20);
    expect(Number(source.total)).toBe(8);
    // The table still has its bill.
    expect(source.tableId).toBe(world.assignedTableId);
    expect(
      (await fixture.prisma.diningTable.findUniqueOrThrow({ where: { id: world.assignedTableId } }))
        .status,
    ).toBe('OCCUPIED');
  });

  it('keeps sending the next round to the main bill, not the split-off one', async () => {
    const { order, old } = await twoParties();
    const res = await split(order.id, { lines: [{ itemId: old.id, quantity: 2 }] }).expect(201);

    // A waiter sends another basket to the table.
    const next = await auth(request(server()).post('/orders'))
      .send({
        orderType: 'DINE_IN',
        tableId: world.assignedTableId,
        items: [{ itemType: 'DISH', dishId: world.altDishId, quantity: 1 }],
      })
      .expect(201);
    expect(next.body.id).toBe(order.id);
    expect((await load(res.body.split.id)).items).toHaveLength(1);

    // The table answers with its main bill.
    const active = await auth(
      request(server()).get(`/orders/active?tableId=${world.assignedTableId}`),
    ).expect(200);
    expect(active.body.order.id).toBe(order.id);

    // Both bills are open at the table; the cashier's table list shows both.
    const open = await fixture.prisma.order.findMany({
      where: { tableId: world.assignedTableId, orderStatus: { notIn: ['CLOSED', 'CANCELLED'] } },
    });
    expect(open.map((o) => o.id).sort()).toEqual([order.id, res.body.split.id].sort());
  });

  it('still refuses a second main bill at a table', async () => {
    const { order } = await twoParties();
    await expect(
      fixture.prisma.order.create({
        data: {
          tenantId: order.tenantId,
          branchId: order.branchId,
          shiftId: order.shiftId,
          orderNumber: 9999,
          orderType: 'DINE_IN',
          tableId: world.assignedTableId,
          orderStatus: 'OPEN',
        },
      }),
    ).rejects.toThrow();
  });

  it('splits part of a line, keeping its extras on both halves', async () => {
    const created = await auth(request(server()).post('/orders'))
      .send({
        orderType: 'DINE_IN',
        tableId: world.assignedTableId,
        items: [
          { itemType: 'DISH', dishId: world.dishId, quantity: 3, extraIds: [world.extraId] },
          { itemType: 'DISH', dishId: world.altDishId, quantity: 1 },
        ],
      })
      .expect(201);
    const order = await load(created.body.id);
    const line = order.items.find((i) => i.dishId === world.dishId)!;
    const unit = Number(line.unitPrice);

    const res = await split(order.id, { lines: [{ itemId: line.id, quantity: 1 }] }).expect(201);

    const source = await fixture.prisma.orderItem.findUniqueOrThrow({
      where: { id: line.id },
      include: { extras: true },
    });
    expect(source.quantity).toBe(2);
    expect(Number(source.totalPrice)).toBe(unit * 2);
    const moved = await fixture.prisma.orderItem.findFirstOrThrow({
      where: { orderId: res.body.split.id },
      include: { extras: true },
    });
    expect(moved.id).not.toBe(line.id);
    expect(moved.quantity).toBe(1);
    expect(Number(moved.totalPrice)).toBe(unit);
    expect(moved.extras.map((e) => e.extraId)).toEqual(source.extras.map((e) => e.extraId));
    expect(Number((await load(res.body.split.id)).total)).toBe(unit);
  });

  it('carries the table service charge to the new order and reprices both', async () => {
    await fixture.prisma.serviceCharge.create({
      data: {
        branchId: world.branchId,
        name: 'Service',
        nameRu: 'Обслуживание',
        direction: 'CHARGE',
        chargeType: 'PERCENT',
        amount: '10',
        isAuto: true,
      },
    });
    const { order, old } = await twoParties();
    expect(Number((await load(order.id)).total)).toBe(30.8);

    const res = await split(order.id, { lines: [{ itemId: old.id, quantity: 2 }] }).expect(201);

    const source = await load(order.id);
    const created = await load(res.body.split.id);
    expect(created.serviceCharges).toHaveLength(1);
    expect(Number(created.total)).toBe(22);
    expect(Number(source.total)).toBe(8.8);
  });

  it('prints nothing new in the kitchen and keeps what was cooked', async () => {
    await fixture.prisma.kitchenStation.update({
      where: { id: world.stationId },
      data: { printerIp: '127.0.0.1', printerPort: printer.port },
    });
    const { order, old } = await twoParties();
    await autoPrint.flush(order.id);
    printer.received.length = 0;
    const before = await fixture.prisma.orderItem.findUniqueOrThrow({ where: { id: old.id } });
    expect(before.printedAt).not.toBeNull();

    const res = await split(order.id, { lines: [{ itemId: old.id, quantity: 2 }] }).expect(201);
    await autoPrint.flush(res.body.split.id);
    await autoPrint.flush(order.id);

    expect(printer.received).toHaveLength(0);
    const after = await fixture.prisma.orderItem.findUniqueOrThrow({ where: { id: old.id } });
    expect(after.printedAt).toEqual(before.printedAt);
    expect(after.lockedAt).toEqual(before.lockedAt);
    expect((await load(res.body.split.id)).orderStatus).toBe('SENT_TO_KITCHEN');
  });

  it('puts the new order at a free table when one is named', async () => {
    const { order, old } = await twoParties();

    const res = await split(order.id, {
      lines: [{ itemId: old.id, quantity: 2 }],
      tableId: world.otherTableId,
    }).expect(201);

    expect(res.body.split.tableId).toBe(world.otherTableId);
    expect(
      (await fixture.prisma.diningTable.findUniqueOrThrow({ where: { id: world.otherTableId } }))
        .status,
    ).toBe('OCCUPIED');
  });

  it('refuses to take everything — that is moving the table', async () => {
    const { order, old, fresh } = await twoParties();

    const res = await split(order.id, {
      lines: [
        { itemId: old.id, quantity: 2 },
        { itemId: fresh.id, quantity: 1 },
      ],
    }).expect(400);
    expect(res.body.message).toContain('Nothing would be left');
  });

  it('refuses more than the line holds, or a line of another order', async () => {
    const { order, old } = await twoParties();

    await split(order.id, { lines: [{ itemId: old.id, quantity: 3 }] }).expect(400);
    await split(order.id, {
      lines: [{ itemId: '00000000-0000-4000-8000-000000000000', quantity: 1 }],
    }).expect(400);
  });

  it('refuses an order with money on it', async () => {
    const { order, old } = await twoParties();
    await auth(request(server()).post(`/orders/${order.id}/payments`))
      .send({ type: 'CASH', amount: 5 })
      .expect(201);

    const res = await split(order.id, { lines: [{ itemId: old.id, quantity: 1 }] }).expect(400);
    expect(res.body.message).toContain('money');
  });

  it('refuses a cancelled order', async () => {
    const { order, old } = await twoParties();
    await auth(request(server()).post(`/orders/${order.id}/cancel`))
      .send({ reason: 'Guest left' })
      .expect(201);

    await split(order.id, { lines: [{ itemId: old.id, quantity: 1 }] }).expect(400);
  });
});

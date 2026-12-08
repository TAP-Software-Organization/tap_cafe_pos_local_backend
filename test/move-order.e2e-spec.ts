import request from 'supertest';
import { AutoPrintService } from '../src/modules/kitchen/auto-print.service';
import { AppFixture } from './app-fixture';
import { FakePrinter } from './fake-printer';
import { TestWorld, buildWorld } from './seed-fixture';

/// Guests get up and sit somewhere else. The bill goes with them — the same
/// bill, with the same number and the same round the kitchen is halfway
/// through, at a different table.
describe('moving an order to another table', () => {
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

  const open = async (tableId: string) => {
    const res = await request(server())
      .post('/orders')
      .set('Authorization', `Bearer ${token}`)
      .send({
        orderType: 'DINE_IN',
        tableId,
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
      })
      .expect(201);
    return res.body as { id: string; orderNumber: number };
  };

  const move = (orderId: string, tableId: string) =>
    request(server())
      .patch(`/orders/${orderId}/table`)
      .set('Authorization', `Bearer ${token}`)
      .send({ tableId });

  const table = (id: string) =>
    fixture.prisma.diningTable.findUniqueOrThrow({ where: { id } });

  it('carries the same order to the new table', async () => {
    const order = await open(world.assignedTableId);

    const res = await move(order.id, world.otherTableId).expect(200);

    expect(res.body.id).toBe(order.id);
    expect(res.body.orderNumber).toBe(order.orderNumber);
    expect(res.body.tableId).toBe(world.otherTableId);
    expect(res.body.items).toHaveLength(1);
  });

  it('frees the table the guests left and fills the one they took', async () => {
    const order = await open(world.assignedTableId);

    await move(order.id, world.otherTableId).expect(200);

    expect((await table(world.assignedTableId)).status).toBe('FREE');
    expect((await table(world.otherTableId)).status).toBe('OCCUPIED');
  });

  it('onto a table that already has a bill, sits beside it as a separate bill', async () => {
    // 8 Dec 2026: a busy table is no longer a refusal. The bill already there
    // stays the table's main one — the waiter's next round goes onto it.
    const order = await open(world.assignedTableId);
    const there = await open(world.otherTableId);

    const res = await move(order.id, world.otherTableId).expect(200);

    expect(res.body.tableId).toBe(world.otherTableId);
    expect(res.body.splitFromOrderId).toBe(there.id);
    const active = await request(server())
      .get(`/orders/active?tableId=${world.otherTableId}`)
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    expect(active.body.order.id).toBe(there.id);
    expect((await table(world.assignedTableId)).status).toBe('FREE');
  });

  it('will not move an order onto its own table', async () => {
    const order = await open(world.assignedTableId);

    await move(order.id, world.assignedTableId).expect(400);
  });

  it('will not move into the middle of a banquet', async () => {
    // The other table has been pushed into a third one's party, so its bill
    // is not its own to take.
    const third = await fixture.prisma.diningTable.create({
      data: {
        hallId: (await table(world.assignedTableId)).hallId,
        name: 'Table 3',
      },
    });
    await request(server())
      .post(`/tables/tables/${third.id}/join`)
      .set('Authorization', `Bearer ${token}`)
      .send({ tableIds: [world.otherTableId] })
      .expect(201);
    const order = await open(world.assignedTableId);

    const res = await move(order.id, world.otherTableId).expect(400);
    expect(res.body.message).toContain('joined');
  });

  it('seats a takeaway order at a table: it becomes a dine-in order there', async () => {
    const res = await request(server())
      .post('/orders')
      .set('Authorization', `Bearer ${token}`)
      .send({
        orderType: 'TAKEAWAY',
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
      })
      .expect(201);

    const moved = await move(res.body.id, world.otherTableId).expect(200);

    expect(moved.body.orderType).toBe('DINE_IN');
    expect(moved.body.tableId).toBe(world.otherTableId);
    expect(moved.body.splitFromOrderId).toBeNull();
    expect((await table(world.otherTableId)).status).toBe('OCCUPIED');
  });

  it('will not move a bill that is already settled', async () => {
    const order = await open(world.assignedTableId);
    await request(server())
      .post(`/orders/${order.id}/cancel`)
      .set('Authorization', `Bearer ${token}`)
      .send({ reason: 'Guest left' })
      .expect(201);

    await move(order.id, world.otherTableId).expect(400);
  });

  it('tells the kitchen where the food goes now', async () => {
    await fixture.prisma.kitchenStation.update({
      where: { id: world.stationId },
      data: { printerIp: '127.0.0.1', printerPort: printer.port },
    });
    const order = await open(world.assignedTableId);
    await autoPrint.flush(order.id);
    printer.received.length = 0;

    await move(order.id, world.otherTableId).expect(200);

    expect(printer.printedText).toContain('Table 2');
  });

  it('says nothing to a kitchen that has not been given the order yet', async () => {
    await fixture.prisma.kitchenStation.update({
      where: { id: world.stationId },
      data: { printerIp: '127.0.0.1', printerPort: printer.port },
    });
    // No flush: nothing of this order is on any rail, so there is nothing to
    // redirect and no reason to wake the printer.
    const order = await open(world.assignedTableId);

    await move(order.id, world.otherTableId).expect(200);

    expect(printer.received).toHaveLength(0);
  });

  it('keeps a waiter out of a table that is not theirs', async () => {
    const waiterToken = fixture.tokenFor(world.waiterCtx);
    const order = await open(world.otherTableId);

    // The waiter is assigned to Table 1, and this order is sitting at Table 2.
    await request(server())
      .patch(`/orders/${order.id}/table`)
      .set('Authorization', `Bearer ${waiterToken}`)
      .send({ tableId: world.assignedTableId })
      .expect(403);
  });
});

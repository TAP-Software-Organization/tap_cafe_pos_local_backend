import request from 'supertest';
import { SyncedOrdersService } from '../src/modules/orders/synced-orders.service';
import { SyncEngineService } from '../src/modules/sync/sync-engine.service';
import { OutboxEntry } from '../src/modules/sync/sync.types';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// A cash delivery: the courier pays the cafe the bill without the delivery
/// fee at pickup, takes food and fee from the guest, and keeps the fee. The
/// order is finished only when the courier has delivered it (Rasul, 17 Oct
/// 2026). Before this, the courier's payment closed the order on the spot and
/// it vanished from the courier's app with the food still in the bag.
describe('a delivery the courier pays for at pickup', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let token: string;
  let engine: SyncEngineService;
  let entrySeq = 1000n;

  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    token = fixture.tokenFor(world.cashierCtx);
    engine = fixture.app.get(SyncEngineService);
    await fixture.prisma.branch.update({
      where: { id: world.branchId },
      data: { deliveryFee: 10 },
    });
  });

  const server = () => fixture.app.getHttpServer();
  const auth = (req: request.Test, t = token) => req.set('Authorization', `Bearer ${t}`);

  const reload = (id: string) =>
    fixture.prisma.order.findUniqueOrThrow({
      where: { id },
      include: { payments: { orderBy: { createdAt: 'asc' } } },
    });

  async function makeCourier(phone = '+99365000001') {
    const user = await fixture.prisma.user.create({
      data: { tenantId: world.tenantId, phone, username: `Courier ${phone}` },
    });
    return fixture.prisma.courier.create({
      data: { userId: user.id, branchId: world.branchId, vehicleType: 'BIKE' },
    });
  }

  /// A delivery the kitchen has, with a courier named on it.
  async function deliveryWithCourier(
    courierPhone = '+99365000001',
  ): Promise<{ id: string; total: number; due: number }> {
    const res = await auth(request(server()).post('/orders'))
      .send({
        orderType: 'DELIVERY',
        deliveryAddress: 'Ashgabat, Oguzhan 12',
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 10 }],
      })
      .expect(201);
    const id = res.body.id as string;
    await auth(request(server()).post(`/orders/${id}/send-to-kitchen`)).expect(201);
    const courier = await makeCourier(courierPhone);
    await auth(request(server()).post('/couriers/assign'))
      .send({ orderId: id, courierId: courier.id })
      .expect(201);
    const order = await reload(id);
    return {
      id,
      total: Number(order.total),
      due: Number(order.total) - Number(order.deliveryFee),
    };
  }

  const pay = (orderId: string, body: Record<string, unknown>) =>
    auth(request(server()).post(`/orders/${orderId}/payments`)).send(body);

  const courierReturned = (orderId: string, body: Record<string, unknown> = {}, t = token) =>
    auth(request(server()).post(`/orders/${orderId}/courier-returned`), t).send(body);

  /// A row as the server sends it: the whole row, as the server has it, with
  /// the server's change on top. `stale` is what the server's copy may still
  /// say because the box's own write had not reached it yet.
  async function serverWrites(
    table: 'orders' | 'deliveries',
    where: { id?: string; orderId?: string },
    changes: Record<string, unknown>,
  ): Promise<OutboxEntry> {
    const column = where.id ? 'id' : 'order_id';
    const value = where.id ?? where.orderId;
    const [{ row }] = await fixture.prisma.$queryRawUnsafe<{ row: Record<string, unknown> }[]>(
      `SELECT to_jsonb(t) AS row FROM ${table} t WHERE ${column} = $1::uuid`,
      value,
    );
    entrySeq += 1n;
    return {
      id: entrySeq,
      tableName: table,
      rowPk: JSON.stringify({ id: row['id'] }),
      op: 'UPDATE',
      payload: { ...row, ...changes },
      rowVersion: 50,
      origin: 'remote',
      occurredAt: new Date(Date.now() + 1000),
    };
  }

  /// The courier's "Delivered" as it reaches the box: the delivery and the
  /// order, each a whole row. The server's order copy has no payment on it —
  /// the worst case, where the box's payment had not reached it yet.
  async function courierDelivered(orderId: string, closedAt = new Date()) {
    return [
      await serverWrites('deliveries', { orderId }, {
        status: 'DELIVERED',
        delivered_at: closedAt.toISOString(),
      }),
      await serverWrites('orders', { id: orderId }, {
        order_status: 'DELIVERED',
        closed_at: closedAt.toISOString(),
        amount_paid: 0,
        paid_at: null,
      }),
    ];
  }

  async function courierFailed(orderId: string, reason = 'NO_ANSWER') {
    await engine.apply([
      await serverWrites('deliveries', { orderId }, {
        status: 'FAILED',
        failed_at: new Date().toISOString(),
        fail_reason: reason,
      }),
      await serverWrites('orders', { id: orderId }, { order_status: 'READY' }),
    ]);
  }

  /// The close after a sync runs off the applier's handler, not inside apply.
  async function eventually<T>(read: () => Promise<T>, ok: (v: T) => boolean): Promise<T> {
    let last = await read();
    for (let i = 0; i < 40 && !ok(last); i++) {
      await new Promise((r) => setTimeout(r, 50));
      last = await read();
    }
    return last;
  }
  const settle = () => new Promise((r) => setTimeout(r, 300));

  /// The till's "Доставлен": the cafe says the food reached the guest.
  const delivered = (orderId: string, t = token) =>
    auth(request(server()).post(`/orders/${orderId}/delivered`), t).send({});

  /// What selling this order took off the shelves.
  const soldFromStock = async (orderId: string) => {
    const items = await fixture.prisma.orderItem.findMany({
      where: { orderId },
      select: { id: true },
    });
    return fixture.prisma.stockMovement.count({
      where: { reason: 'SALE', sourceId: { in: items.map((i) => i.id) } },
    });
  };

  describe('what the order says the courier pays', () => {
    it('is the total without the delivery fee', async () => {
      const { id, due } = await deliveryWithCourier();

      const res = await auth(request(server()).get(`/orders/${id}`)).expect(200);

      expect(Number(res.body.courierDue)).toBeCloseTo(due, 2);
      expect(Number(res.body.courierDueLeft)).toBeCloseTo(due, 2);
      expect(res.body).toHaveProperty('paymentMethod');
    });

    it('is nothing for a card delivery, paid or not', async () => {
      // The guest pays by card, never through the courier — the server's
      // payAtPickup says the same (null for CARD).
      const { id } = await deliveryWithCourier();
      await fixture.prisma.order.update({ where: { id }, data: { paymentMethod: 'CARD' } });

      const res = await auth(request(server()).get(`/orders/${id}`)).expect(200);

      expect(Number(res.body.courierDue)).toBe(0);
      expect(Number(res.body.courierDueLeft)).toBe(0);
    });

    it('does not close a card delivery whose card payment never came', async () => {
      const { id } = await deliveryWithCourier();
      await fixture.prisma.order.update({ where: { id }, data: { paymentMethod: 'CARD' } });

      await engine.apply(await courierDelivered(id));
      await settle();

      expect((await reload(id)).orderStatus).toBe('DELIVERED');
    });

    it('closes a delivered card order the moment the till takes the whole total', async () => {
      const { id, total } = await deliveryWithCourier();
      await fixture.prisma.order.update({ where: { id }, data: { paymentMethod: 'CARD' } });
      await engine.apply(await courierDelivered(id));
      await settle();
      expect((await reload(id)).orderStatus).toBe('DELIVERED');

      await pay(id, { type: 'CARD', amount: total }).expect(201);

      const order = await reload(id);
      expect(order.orderStatus).toBe('CLOSED');
      expect(order.paidAt).not.toBeNull();
    });

    it('is not there for a table order', async () => {
      const res = await auth(request(server()).post('/orders'))
        .send({
          orderType: 'DINE_IN',
          tableId: world.assignedTableId,
          items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
        })
        .expect(201);
      expect(res.body.courierDue).toBeNull();
      expect(res.body.courierDueLeft).toBeNull();
    });
  });

  describe('paying', () => {
    it('marks a delivery paid without closing it', async () => {
      const { id, due } = await deliveryWithCourier();
      const before = await reload(id);

      const res = await pay(id, { type: 'CASH', amount: due }).expect(201);

      expect(res.body.orderStatus).toBe(before.orderStatus);
      expect(res.body.paidAt).not.toBeNull();
      expect(res.body.closedAt).toBeNull();
      expect(Number(res.body.courierDueLeft)).toBe(0);
      const order = await reload(id);
      expect(order.orderStatus).toBe(before.orderStatus);
      expect(Number(order.amountPaid)).toBeCloseTo(due, 2);
    });

    it('does not close a free delivery paid in full either', async () => {
      // Free delivery: the courier's share is the whole total. Whether a
      // payment closes the order depends on the order type, not the amount.
      await fixture.prisma.branch.update({
        where: { id: world.branchId },
        data: { deliveryFee: 0 },
      });
      const { id, total } = await deliveryWithCourier();

      await pay(id, { type: 'CASH', amount: total }).expect(201);

      const order = await reload(id);
      expect(order.orderStatus).not.toBe('CLOSED');
      expect(order.paidAt).not.toBeNull();
      expect(order.closedAt).toBeNull();
    });

    it('keeps the courier able to be changed after paying', async () => {
      const { id, due } = await deliveryWithCourier();
      await pay(id, { type: 'CASH', amount: due }).expect(201);
      const other = await makeCourier('+99365000002');

      await auth(request(server()).post('/couriers/assign'))
        .send({ orderId: id, courierId: other.id })
        .expect(201);
    });

    it('takes paidAt back when the courier payment is voided', async () => {
      const { id, due } = await deliveryWithCourier();
      const paid = await pay(id, { type: 'CASH', amount: due }).expect(201);
      const paymentId = paid.body.payments[0].id as string;

      await auth(request(server()).post(`/payments/${paymentId}/void`)).expect(201);

      const order = await reload(id);
      expect(order.paidAt).toBeNull();
      expect(Number(order.amountPaid)).toBe(0);
    });

    it('still closes a table order the moment it is paid', async () => {
      const res = await auth(request(server()).post('/orders'))
        .send({
          orderType: 'DINE_IN',
          tableId: world.assignedTableId,
          items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 10 }],
        })
        .expect(201);

      await pay(res.body.id, { type: 'CASH', amount: Number(res.body.total) }).expect(201);

      const order = await reload(res.body.id);
      expect(order.orderStatus).toBe('CLOSED');
      expect(order.closedAt).not.toBeNull();
    });

    it('still closes a takeaway the moment it is paid', async () => {
      const res = await auth(request(server()).post('/orders'))
        .send({
          orderType: 'TAKEAWAY',
          items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 10 }],
        })
        .expect(201);

      await pay(res.body.id, { type: 'CASH', amount: Number(res.body.total) }).expect(201);

      expect((await reload(res.body.id)).orderStatus).toBe('CLOSED');
    });
  });

  describe('a server row that has not seen the payment yet', () => {
    // The courier pays at the till and taps "Picked up" a second later; the
    // server's row — newer, but written before the payment reached it —
    // comes down whole. It must not take the money off the box.
    it('does not wipe the courier payment', async () => {
      const { id, due } = await deliveryWithCourier();
      await pay(id, { type: 'CASH', amount: due }).expect(201);
      const paidAt = (await reload(id)).paidAt;

      await engine.apply([
        await serverWrites('orders', { id }, {
          order_status: 'OUT_FOR_DELIVERY',
          amount_paid: 0,
          paid_at: null,
        }),
      ]);

      const order = await reload(id);
      // The courier's step lands…
      expect(order.orderStatus).toBe('OUT_FOR_DELIVERY');
      // …the money stays.
      expect(Number(order.amountPaid)).toBeCloseTo(due, 2);
      expect(order.paidAt?.getTime()).toBe(paidAt?.getTime());
      const res = await auth(request(server()).get(`/orders/${id}`)).expect(200);
      expect(Number(res.body.courierDueLeft)).toBe(0);
    });

    it('does not reopen a table order the box closed on payment', async () => {
      const created = await auth(request(server()).post('/orders'))
        .send({
          orderType: 'DINE_IN',
          tableId: world.assignedTableId,
          items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 10 }],
        })
        .expect(201);
      const id = created.body.id as string;
      const total = Number(created.body.total);
      const staleCopy = await serverWrites('orders', { id }, {});
      await pay(id, { type: 'CASH', amount: total }).expect(201);
      const closed = await reload(id);

      await engine.apply([{ ...staleCopy, occurredAt: new Date(Date.now() + 2000) }]);

      const order = await reload(id);
      expect(order.orderStatus).toBe('CLOSED');
      expect(order.closedAt?.getTime()).toBe(closed.closedAt?.getTime());
      expect(Number(order.amountPaid)).toBeCloseTo(total, 2);
    });

    it('leaves an order with no money on the box exactly as the server sent it', async () => {
      const { id } = await deliveryWithCourier();

      await engine.apply([
        await serverWrites('orders', { id }, { order_status: 'OUT_FOR_DELIVERY', amount_paid: 0 }),
      ]);

      const order = await reload(id);
      expect(order.orderStatus).toBe('OUT_FOR_DELIVERY');
      expect(Number(order.amountPaid)).toBe(0);
    });
  });

  describe('when the courier has delivered', () => {
    it('closes an order the courier paid for', async () => {
      const { id, due } = await deliveryWithCourier();
      await pay(id, { type: 'CASH', amount: due }).expect(201);
      const deliveredAt = new Date(Date.now() - 5_000);

      await engine.apply(await courierDelivered(id, deliveredAt));

      const order = await eventually(
        () => reload(id),
        (o) => o.orderStatus === 'CLOSED',
      );
      expect(order.orderStatus).toBe('CLOSED');
      // The server's copy said 0 — the box counts its own payment rows.
      expect(Number(order.amountPaid)).toBeCloseTo(due, 2);
      expect(order.paidAt).not.toBeNull();
      // The moment it was delivered, as the server stamped it.
      expect(order.closedAt?.getTime()).toBe(deliveredAt.getTime());
      // A closed delivery is a sale: its food comes off the shelves, as a
      // table order's does. It never did for a delivery.
      expect(await soldFromStock(id)).toBeGreaterThan(0);
    });

    it('leaves a delivered order nobody paid for open, for the till to see', async () => {
      const { id } = await deliveryWithCourier();

      await engine.apply(await courierDelivered(id));
      await settle();

      const order = await reload(id);
      expect(order.orderStatus).toBe('DELIVERED');
      expect(order.paidAt).toBeNull();
    });

    it('waits for the delivery row before closing on the order row alone', async () => {
      const { id, due } = await deliveryWithCourier();
      await pay(id, { type: 'CASH', amount: due }).expect(201);
      const [deliveryRow, orderRow] = await courierDelivered(id);

      await engine.apply([orderRow]);
      await settle();
      expect((await reload(id)).orderStatus).toBe('DELIVERED');

      await engine.apply([deliveryRow]);
      const order = await eventually(
        () => reload(id),
        (o) => o.orderStatus === 'CLOSED',
      );
      expect(order.orderStatus).toBe('CLOSED');
    });

    it('closes off the delivery row when the order row lost to a later payment', async () => {
      // The courier taps Delivered (T3) while the box is offline; the cashier
      // takes the courier's money afterwards (T4). The box's T4 row beats the
      // server's T3 order row, so the order row here never says DELIVERED —
      // only the delivery row does.
      const { id, due } = await deliveryWithCourier();
      const [deliveryRow, orderRow] = await courierDelivered(id);
      const t3 = new Date(Date.now() - 60_000);
      await pay(id, { type: 'CASH', amount: due }).expect(201);
      const liveStatus = (await reload(id)).orderStatus;

      await engine.apply([
        { ...deliveryRow, occurredAt: t3 },
        { ...orderRow, occurredAt: t3 },
      ]);

      const order = await eventually(
        () => reload(id),
        (o) => o.orderStatus === 'CLOSED',
      );
      expect(liveStatus).not.toBe('DELIVERED');
      expect(order.orderStatus).toBe('CLOSED');
      expect(Number(order.amountPaid)).toBeCloseTo(due, 2);
    });

    it('closes when the money comes after a delivery the order row never showed', async () => {
      const { id, due } = await deliveryWithCourier();
      const [deliveryRow] = await courierDelivered(id);
      await engine.apply([deliveryRow]);
      await settle();
      expect((await reload(id)).orderStatus).not.toBe('CLOSED');

      await pay(id, { type: 'CASH', amount: due }).expect(201);

      expect((await reload(id)).orderStatus).toBe('CLOSED');
    });

    it('does not close on an order row that says DELIVERED over a delivery that does not', async () => {
      const { id, due } = await deliveryWithCourier();
      await pay(id, { type: 'CASH', amount: due }).expect(201);
      const [, orderRow] = await courierDelivered(id);

      await engine.apply([orderRow]);
      await settle();

      expect((await reload(id)).orderStatus).toBe('DELIVERED');
      expect(await fixture.app.get(SyncedOrdersService).closeIfDelivered(id)).toBeNull();
    });

    it('closes a delivered order when the money comes in afterwards', async () => {
      const { id, due } = await deliveryWithCourier();
      await engine.apply(await courierDelivered(id));
      await settle();

      await pay(id, { type: 'CASH', amount: due }).expect(201);

      const order = await reload(id);
      expect(order.orderStatus).toBe('CLOSED');
      expect(order.paidAt).not.toBeNull();
    });
  });

  describe('when the till says it was delivered', () => {
    // The bug (Rasul, 4 Dec 2026): "Когда статус заказа оплачен курьером, он
    // не отмечается как завершенный". The courier paid at pickup, nobody
    // tapped Delivered in the courier app, and the till had no way to finish
    // the order — it stayed "Оплачено курьером" for good.
    it('closes a delivery the courier paid for', async () => {
      const { id, due } = await deliveryWithCourier();
      await pay(id, { type: 'CASH', amount: due }).expect(201);
      const paid = await reload(id);
      expect(paid.orderStatus).not.toBe('CLOSED');

      const res = await delivered(id).expect(201);

      expect(res.body.orderStatus).toBe('CLOSED');
      const order = await reload(id);
      expect(order.orderStatus).toBe('CLOSED');
      expect(order.closedAt).not.toBeNull();
      // Paid when the courier paid, not now.
      expect(order.paidAt?.getTime()).toBe(paid.paidAt?.getTime());
      expect(Number(order.amountPaid)).toBeCloseTo(due, 2);
      const run = await fixture.prisma.delivery.findUniqueOrThrow({ where: { orderId: id } });
      expect(run.status).toBe('DELIVERED');
      expect(run.deliveredAt).not.toBeNull();
      expect(run.pickedUpAt).not.toBeNull();
      expect(await soldFromStock(id)).toBeGreaterThan(0);
    });

    it('sends the delivered run and the closed order to the server', async () => {
      const { id, due } = await deliveryWithCourier();
      await pay(id, { type: 'CASH', amount: due }).expect(201);

      await delivered(id).expect(201);

      const run = await fixture.prisma.delivery.findUniqueOrThrow({ where: { orderId: id } });
      const queued = await fixture.prisma.$queryRawUnsafe<{ table_name: string; status: string }[]>(
        `SELECT table_name, coalesce(payload->>'status', payload->>'order_status') AS status
           FROM sync_outbox
          WHERE (table_name = 'deliveries' AND row_pk::jsonb->>'id' = $1)
             OR (table_name = 'orders' AND row_pk::jsonb->>'id' = $2)
          ORDER BY id DESC`,
        run.id,
        id,
      );
      expect(queued.find((q) => q.table_name === 'deliveries')?.status).toBe('DELIVERED');
      expect(queued.find((q) => q.table_name === 'orders')?.status).toBe('CLOSED');
    });

    it('keeps an unpaid one open until the courier pays, then closes it', async () => {
      const { id, due } = await deliveryWithCourier();

      const res = await delivered(id).expect(201);

      expect(res.body.orderStatus).toBe('DELIVERED');
      expect(Number(res.body.courierDueLeft)).toBeCloseTo(due, 2);
      await pay(id, { type: 'CASH', amount: due }).expect(201);
      expect((await reload(id)).orderStatus).toBe('CLOSED');
    });

    it('can be said twice', async () => {
      const { id, due } = await deliveryWithCourier();
      await pay(id, { type: 'CASH', amount: due }).expect(201);
      await delivered(id).expect(201);
      const first = await reload(id);

      const res = await delivered(id).expect(201);

      expect(res.body.orderStatus).toBe('CLOSED');
      expect((await reload(id)).closedAt?.getTime()).toBe(first.closedAt?.getTime());
    });

    it('agrees with the courier tapping Delivered afterwards', async () => {
      const { id, due } = await deliveryWithCourier();
      await pay(id, { type: 'CASH', amount: due }).expect(201);
      await delivered(id).expect(201);

      // The server's late copy of the courier's own tap, money and all stale.
      await engine.apply(await courierDelivered(id));
      await settle();

      const order = await reload(id);
      expect(order.orderStatus).toBe('CLOSED');
      expect(Number(order.amountPaid)).toBeCloseTo(due, 2);
    });

    it('closes a delivery the cafe carried without a courier in the system', async () => {
      const res = await auth(request(server()).post('/orders'))
        .send({
          orderType: 'DELIVERY',
          deliveryAddress: 'Ashgabat, Oguzhan 12',
          items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
        })
        .expect(201);
      const id = res.body.id as string;
      await auth(request(server()).post(`/orders/${id}/send-to-kitchen`)).expect(201);
      const { courierDueLeft } = (await auth(request(server()).get(`/orders/${id}`)).expect(200)).body;
      await pay(id, { type: 'CASH', amount: Number(courierDueLeft) }).expect(201);

      await delivered(id).expect(201);

      expect((await reload(id)).orderStatus).toBe('CLOSED');
    });

    it('is refused once the courier reported a failed delivery', async () => {
      const { id, due } = await deliveryWithCourier();
      await pay(id, { type: 'CASH', amount: due }).expect(201);
      await courierFailed(id);

      await delivered(id).expect(400);
      expect((await reload(id)).orderStatus).toBe('READY');
    });

    it('is refused on a cancelled order and on a table order', async () => {
      const { id } = await deliveryWithCourier();
      await auth(request(server()).post(`/orders/${id}/cancel`)).send({ reason: 'guest' }).expect(201);
      await delivered(id).expect(400);

      const table = await auth(request(server()).post('/orders'))
        .send({
          orderType: 'DINE_IN',
          tableId: world.assignedTableId,
          items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
        })
        .expect(201);
      await delivered(table.body.id).expect(400);
    });
  });

  describe('the reconcile that catches a close that did not happen', () => {
    // The close normally runs when the delivery row lands. If it failed then,
    // that row is not coming again — the timer (and the boot) has to find it.
    const deliveredWithoutClose = (orderId: string) =>
      fixture.prisma.delivery.update({
        where: { orderId },
        data: { status: 'DELIVERED', deliveredAt: new Date() },
      });

    it('closes a paid, delivered order that was left open', async () => {
      const { id, due } = await deliveryWithCourier();
      await pay(id, { type: 'CASH', amount: due }).expect(201);
      await deliveredWithoutClose(id);
      expect((await reload(id)).orderStatus).not.toBe('CLOSED');

      const closed = await fixture.app.get(SyncedOrdersService).reconcileDelivered();

      expect(closed).toBe(1);
      expect((await reload(id)).orderStatus).toBe('CLOSED');
    });

    it('reaches today’s order past a pile of old unpaid ones', async () => {
      const { id, due } = await deliveryWithCourier();
      await pay(id, { type: 'CASH', amount: due }).expect(201);
      await deliveredWithoutClose(id);
      // An old delivered order nobody paid: outside the window, not looked at.
      const old = await deliveryWithCourier('+99365000010');
      await deliveredWithoutClose(old.id);
      await fixture.prisma.order.update({
        where: { id: old.id },
        data: { createdAt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000) },
      });

      expect(await fixture.app.get(SyncedOrdersService).reconcileDelivered()).toBe(1);
      expect((await reload(id)).orderStatus).toBe('CLOSED');
    });

    it('leaves the delivered ones nobody paid for, and everything not delivered', async () => {
      const unpaid = await deliveryWithCourier();
      await deliveredWithoutClose(unpaid.id);
      const onTheWay = await deliveryWithCourier('+99365000009');
      await pay(onTheWay.id, { type: 'CASH', amount: onTheWay.due }).expect(201);

      const closed = await fixture.app.get(SyncedOrdersService).reconcileDelivered();

      expect(closed).toBe(0);
      expect((await reload(unpaid.id)).orderStatus).not.toBe('CLOSED');
      expect((await reload(onTheWay.id)).orderStatus).not.toBe('CLOSED');
    });
  });

  describe('when the food comes back', () => {
    it('refunds the courier into the open shift and cancels the order', async () => {
      const { id, due } = await deliveryWithCourier();
      await pay(id, { type: 'CASH', amount: due }).expect(201);
      await courierFailed(id, 'NO_ANSWER');

      const res = await courierReturned(id).expect(201);

      expect(res.body.orderStatus).toBe('CANCELLED');
      const order = await reload(id);
      expect(order.orderStatus).toBe('CANCELLED');
      expect(order.cancelledReason).toContain('Доставка не удалась');
      expect(order.cancelledReason).toContain('NO_ANSWER');
      expect(Number(order.amountPaid)).toBe(0);
      expect(order.paidAt).toBeNull();

      // Nothing lost: the courier's payment is still there, and the money
      // going back is a row of its own in the shift.
      const [captured, refund] = order.payments;
      expect(order.payments).toHaveLength(2);
      expect(captured.status).toBe('CAPTURED');
      expect(refund).toMatchObject({
        status: 'REFUNDED',
        refundOf: captured.id,
        shiftId: world.shiftId,
        type: 'CASH',
      });
      expect(Number(refund.amount)).toBeCloseTo(due, 2);
      const inShift = await fixture.prisma.orderPayment.findMany({
        where: { shiftId: world.shiftId, status: 'REFUNDED' },
      });
      expect(inShift).toHaveLength(1);
    });

    it('can keep the order for another courier instead', async () => {
      const { id, due } = await deliveryWithCourier();
      await pay(id, { type: 'CASH', amount: due }).expect(201);
      await courierFailed(id);

      const res = await courierReturned(id, { cancel: false }).expect(201);

      expect(res.body.orderStatus).toBe('READY');
      expect(Number(res.body.courierDueLeft)).toBeCloseTo(due, 2);
      const order = await reload(id);
      expect(order.orderStatus).toBe('READY');
      expect(order.paidAt).toBeNull();
      expect(order.payments.map((p) => p.status)).toEqual(['CAPTURED', 'REFUNDED']);

      // The next courier is named and pays at pickup, like the first.
      const next = await makeCourier('+99365000003');
      await auth(request(server()).post('/couriers/assign'))
        .send({ orderId: id, courierId: next.id })
        .expect(201);
      await pay(id, { type: 'CASH', amount: due }).expect(201);
      expect((await reload(id)).orderStatus).toBe('READY');
    });

    it('returns nothing on an order the guest paid online by card', async () => {
      const { id, total } = await deliveryWithCourier();
      await fixture.prisma.order.update({ where: { id }, data: { paymentMethod: 'CARD' } });
      await pay(id, { type: 'CARD', amount: total }).expect(201);
      const before = await auth(request(server()).get(`/orders/${id}`)).expect(200);
      expect(Number(before.body.courierDue)).toBe(0);
      await courierFailed(id);

      await courierReturned(id).expect(201);

      const order = await reload(id);
      expect(order.orderStatus).toBe('CANCELLED');
      expect(order.payments.every((p) => p.status === 'CAPTURED')).toBe(true);
    });

    it('is the only way to cancel a delivery the courier has paid for', async () => {
      const { id, due } = await deliveryWithCourier();
      await pay(id, { type: 'CASH', amount: due }).expect(201);

      const res = await auth(request(server()).post(`/orders/${id}/cancel`))
        .send({ reason: 'Guest changed their mind' })
        .expect(400);

      expect(res.body.message).toContain('courier-returned');
      const order = await reload(id);
      expect(order.orderStatus).not.toBe('CANCELLED');
      expect(order.payments.map((p) => p.status)).toEqual(['CAPTURED']);
    });

    it('still lets an unpaid delivery be cancelled the ordinary way', async () => {
      const { id } = await deliveryWithCourier();

      await auth(request(server()).post(`/orders/${id}/cancel`))
        .send({ reason: 'Guest changed their mind' })
        .expect(201);

      expect((await reload(id)).orderStatus).toBe('CANCELLED');
    });

    it('needs an open shift to give the money back from', async () => {
      const { id, due } = await deliveryWithCourier();
      await pay(id, { type: 'CASH', amount: due }).expect(201);
      await courierFailed(id);
      // The shift the courier paid into is closed and counted.
      await fixture.prisma.shift.update({
        where: { id: world.shiftId },
        data: { status: 'CLOSED', closedAt: new Date() },
      });

      const res = await courierReturned(id).expect(400);

      expect(res.body.message).toContain('open a shift');
      const order = await reload(id);
      expect(order.orderStatus).not.toBe('CANCELLED');
      expect(order.payments.map((p) => p.status)).toEqual(['CAPTURED']);
    });

    it('writes the refund into the shift open now, not the one the courier paid into', async () => {
      const { id, due } = await deliveryWithCourier();
      await pay(id, { type: 'CASH', amount: due }).expect(201);
      await courierFailed(id);
      await fixture.prisma.shift.update({
        where: { id: world.shiftId },
        data: { status: 'CLOSED', closedAt: new Date() },
      });
      const next = await fixture.prisma.shift.create({
        data: { branchId: world.branchId, openedBy: world.cashierCtx.userId, openingCash: 0 },
      });

      await courierReturned(id).expect(201);

      const refund = (await reload(id)).payments.find((p) => p.status === 'REFUNDED');
      expect(refund?.shiftId).toBe(next.id);
    });

    it('is refused while the delivery has not failed', async () => {
      const { id, due } = await deliveryWithCourier();
      await pay(id, { type: 'CASH', amount: due }).expect(201);

      await courierReturned(id).expect(400);

      expect((await reload(id)).payments).toHaveLength(1);
    });

    it('is refused on a table order', async () => {
      const res = await auth(request(server()).post('/orders'))
        .send({
          orderType: 'DINE_IN',
          tableId: world.assignedTableId,
          items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
        })
        .expect(201);

      await courierReturned(res.body.id).expect(400);
    });

    it('is refused to someone who may not take a payment back', async () => {
      const { id, due } = await deliveryWithCourier();
      await pay(id, { type: 'CASH', amount: due }).expect(201);
      await courierFailed(id);

      await courierReturned(id, {}, fixture.tokenFor(world.kitchenCtx)).expect(403);
    });

    describe('who may press it', () => {
      /// Takes rights away from the test cashier, the way an admin would —
      /// a per-user override — so the cashier holds exactly what the real
      /// CASHIER role does: payments.capture, no void, no refund.
      async function withhold(...names: string[]) {
        for (const name of names) {
          const permission = await fixture.prisma.permission.findUniqueOrThrow({ where: { name } });
          await fixture.prisma.userPermissionOverride.create({
            data: {
              userId: world.cashierCtx.userId,
              branchId: world.branchId,
              permissionId: permission.id,
              isGranted: false,
              grantedBy: world.cashierCtx.userId,
            },
          });
        }
      }

      async function failedPaidDelivery() {
        const { id, due } = await deliveryWithCourier();
        const paid = await pay(id, { type: 'CASH', amount: due }).expect(201);
        await courierFailed(id);
        return { id, paymentId: paid.body.payments[0].id as string };
      }

      it('a cashier who may take payments but not void or refund them', async () => {
        const { id } = await failedPaidDelivery();
        await withhold('payments.void', 'payments.refund');

        await courierReturned(id).expect(201);

        const order = await reload(id);
        expect(order.orderStatus).toBe('CANCELLED');
        expect(order.payments.map((p) => p.status)).toEqual(['CAPTURED', 'REFUNDED']);
      });

      it('without that cashier gaining void or refund anywhere else', async () => {
        const { paymentId } = await failedPaidDelivery();
        await withhold('payments.void', 'payments.refund');

        await auth(request(server()).post(`/payments/${paymentId}/refund`))
          .send({ reason: 'x' })
          .expect(403);
        await auth(request(server()).post(`/payments/${paymentId}/void`)).expect(403);
      });

      it('nobody who may not take a payment at all', async () => {
        const { id } = await failedPaidDelivery();
        await withhold('payments.capture', 'payments.void', 'payments.refund');

        await courierReturned(id).expect(403);

        expect((await reload(id)).payments).toHaveLength(1);
      });
    });

    it('tells the till why the delivery failed', async () => {
      const { id } = await deliveryWithCourier();
      await courierFailed(id, 'WRONG_ADDRESS');

      const res = await auth(request(server()).get(`/couriers/order/${id}`)).expect(200);

      expect(res.body).toMatchObject({ status: 'FAILED', failReason: 'WRONG_ADDRESS' });
    });
  });
});

import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';
import { AutoPrintService } from '../src/modules/kitchen/auto-print.service';
import { PreordersService } from '../src/modules/reservations/preorders.service';

/// A guest books a table — by ringing the cafe, or from home through the
/// remote server, which lands the booking here by replication.
describe('reservations', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let token: string;

  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    token = fixture.tokenFor(world.cashierCtx);
  });

  const server = () => fixture.app.getHttpServer();

  const at = (hoursFromNow: number) =>
    new Date(Date.now() + hoursFromNow * 3600_000).toISOString();

  const book = (body: Record<string, unknown> = {}) =>
    request(server())
      .post('/reservations')
      .set('Authorization', `Bearer ${token}`)
      .send({
        customerName: 'Aman',
        customerPhone: '+99365000000',
        reservedFor: at(3),
        guestsCount: 4,
        ...body,
      });

  const list = async (query: Record<string, string> = {}) => {
    const res = await request(server())
      .get('/reservations')
      .query(query)
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    return res.body as {
      id: string;
      status: string;
      tableId: string | null;
      guestsCount: number;
      table: { name: string } | null;
    }[];
  };

  const counts = async () => {
    const res = await request(server())
      .get('/reservations/counts')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    return res.body as { today: number; pending: number };
  };

  /// What a booking taken by the remote server looks like when it lands: no
  /// staff member behind it, no table yet, and nobody here has answered it.
  const arriveFromRemote = (reservedFor = at(4)) =>
    fixture.prisma.reservation.create({
      data: {
        branchId: world.branchId,
        customerNameSnapshot: 'Maral',
        customerPhoneSnapshot: '+99365111111',
        guestsCount: 2,
        reservedFor: new Date(reservedFor),
        status: 'PENDING',
        createdBy: null,
      },
    });


  /// A booking made from home with the food chosen ahead of it: the remote
  /// server prices the cart, creates a PENDING dine-in order and points the
  /// booking at it. Both rows reach us by replication.
  const arriveWithPreorder = async (reservedFor = at(4)) => {
    const order = await fixture.prisma.order.create({
      data: {
        tenantId: world.tenantId,
        branchId: world.branchId,
        orderNumber: Math.floor(Math.random() * 100000),
        orderType: 'DINE_IN',
        orderStatus: 'PENDING',
        subtotal: 40,
        total: 40,
        note: 'Preorder for a reservation',
        items: {
          create: {
            itemType: 'DISH',
            dishId: world.dishId,
            nameSnapshot: 'Latte',
            priceSnapshot: 20,
            unitPrice: 20,
            totalPrice: 40,
            quantity: 2,
          },
        },
      },
    });
    const booking = await fixture.prisma.reservation.create({
      data: {
        branchId: world.branchId,
        customerNameSnapshot: 'Maral',
        customerPhoneSnapshot: '+99365111111',
        guestsCount: 2,
        reservedFor: new Date(reservedFor),
        status: 'PENDING',
        createdBy: null,
        tableId: world.assignedTableId,
        orderId: order.id,
      },
    });
    return { booking, order };
  };

  const orderNow = (id: string) =>
    fixture.prisma.order.findUniqueOrThrow({ where: { id } });

  it('takes a booking at the till, already confirmed', async () => {
    const res = await book().expect(201);

    // The person who took it is the person who decides there is room.
    expect(res.body.status).toBe('CONFIRMED');
    expect(res.body.customerNameSnapshot).toBe('Aman');
    expect(res.body.guestsCount).toBe(4);
    expect(res.body.tableId).toBeNull();
  });

  it('keeps a booking that nobody here took', async () => {
    // The column used to be NOT NULL, which is what a guest booking from home
    // has no answer for.
    const booking = await arriveFromRemote();

    expect(booking.createdBy).toBeNull();
    expect((await list())[0].id).toBe(booking.id);
  });

  it('counts what is expected today and what is unanswered', async () => {
    // Noon, so "in three hours" and "in four hours" are both still today.
    //
    // They were not, after eight in the evening: the server counts today by
    // the calendar day, so the later of the two slid into tomorrow and this
    // went red every night and green every morning. Only Date is faked —
    // real timers still run, or supertest and Prisma would hang.
    jest.useFakeTimers({
      doNotFake: [
        'nextTick',
        'setImmediate',
        'setTimeout',
        'setInterval',
        'clearTimeout',
        'clearInterval',
        'performance',
      ],
      now: new Date(new Date().setHours(12, 0, 0, 0)),
    });
    // Minted under the same clock: a token issued at the real hour reads as
    // issued in the future once the clock has been wound back, and the
    // server refuses it.
    token = fixture.tokenFor(world.cashierCtx);

    await book();
    await arriveFromRemote();
    // Next week: still unanswered, but not today's problem.
    await fixture.prisma.reservation.create({
      data: {
        branchId: world.branchId,
        customerNameSnapshot: 'Later',
        customerPhoneSnapshot: '+99365222222',
        reservedFor: new Date(Date.now() + 7 * 24 * 3600_000),
        status: 'PENDING',
        createdBy: null,
      },
    });

    expect(await counts()).toEqual({ today: 2, pending: 2 });
    jest.useRealTimers();
  });

  it('gives a booking a table and confirms it', async () => {
    const booking = await arriveFromRemote();

    await request(server())
      .patch(`/reservations/${booking.id}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ tableId: world.assignedTableId })
      .expect(200);
    const res = await request(server())
      .post(`/reservations/${booking.id}/confirm`)
      .set('Authorization', `Bearer ${token}`)
      .expect(201);

    expect(res.body.status).toBe('CONFIRMED');
    expect(res.body.table.name).toBe('Table 1');
    expect((await counts()).pending).toBe(0);
  });

  it('will not hold a table that is inside a banquet', async () => {
    await request(server())
      .post(`/tables/tables/${world.assignedTableId}/join`)
      .set('Authorization', `Bearer ${token}`)
      .send({ tableIds: [world.otherTableId] })
      .expect(201);

    const res = await book({ tableId: world.otherTableId }).expect(400);
    expect(res.body.message).toContain('joined');
  });

  it('seats the guests when they arrive, and fills the table', async () => {
    const booking = await book({ tableId: world.assignedTableId }).expect(201);

    const res = await request(server())
      .post(`/reservations/${booking.body.id}/seat`)
      .set('Authorization', `Bearer ${token}`)
      .expect(201);

    expect(res.body.status).toBe('SEATED');
    expect(
      (
        await fixture.prisma.diningTable.findUniqueOrThrow({
          where: { id: world.assignedTableId },
        })
      ).status,
    ).toBe('OCCUPIED');
  });

  it('will not seat a booking with nowhere to sit', async () => {
    const booking = await book().expect(201);

    const res = await request(server())
      .post(`/reservations/${booking.body.id}/seat`)
      .set('Authorization', `Bearer ${token}`)
      .expect(400);
    expect(res.body.message).toContain('table');
  });

  it('turns a booking down and keeps the reason with it', async () => {
    const booking = await arriveFromRemote();

    const res = await request(server())
      .post(`/reservations/${booking.id}/cancel`)
      .set('Authorization', `Bearer ${token}`)
      .send({ reason: 'Полная посадка' })
      .expect(201);

    expect(res.body.status).toBe('CANCELLED');
    expect(res.body.notes).toContain('Полная посадка');
    expect((await counts()).today).toBe(0);
  });

  it('writes off a booking nobody came to', async () => {
    const booking = await book({ tableId: world.assignedTableId }).expect(201);

    const res = await request(server())
      .post(`/reservations/${booking.body.id}/no-show`)
      .set('Authorization', `Bearer ${token}`)
      .expect(201);

    expect(res.body.status).toBe('NO_SHOW');
  });

  it('will not work a booking that is already history', async () => {
    const booking = await book().expect(201);
    await request(server())
      .post(`/reservations/${booking.body.id}/cancel`)
      .set('Authorization', `Bearer ${token}`)
      .send({})
      .expect(201);

    await request(server())
      .post(`/reservations/${booking.body.id}/confirm`)
      .set('Authorization', `Bearer ${token}`)
      .expect(400);
  });

  it('opens the book on today, not on last month', async () => {
    await fixture.prisma.reservation.create({
      data: {
        branchId: world.branchId,
        customerNameSnapshot: 'Yesterday',
        customerPhoneSnapshot: '+99365333333',
        reservedFor: new Date(Date.now() - 2 * 24 * 3600_000),
        status: 'COMPLETED',
        createdBy: null,
      },
    });
    await book();

    const book_ = await list();
    expect(book_.map((r) => r.guestsCount)).toEqual([4]);
  });

  it('can still be asked for a day that has passed', async () => {
    const long = new Date(Date.now() - 2 * 24 * 3600_000);
    await fixture.prisma.reservation.create({
      data: {
        branchId: world.branchId,
        customerNameSnapshot: 'Yesterday',
        customerPhoneSnapshot: '+99365333333',
        reservedFor: long,
        status: 'COMPLETED',
        createdBy: null,
      },
    });

    const past = await list({ from: new Date(Date.now() - 3 * 24 * 3600_000).toISOString() });
    expect(past).toHaveLength(1);
  });

  it('keeps the book away from someone with no floor rights', async () => {
    const cookToken = fixture.tokenFor(world.kitchenCtx);

    await request(server())
      .get('/reservations')
      .set('Authorization', `Bearer ${cookToken}`)
      .expect(403);
  });

  it('shows the till what was ordered ahead of the booking', async () => {
    await arriveWithPreorder();

    const [card] = (await list()) as unknown as {
      order: { total: string; items: { nameSnapshot: string; quantity: number }[] } | null;
    }[];

    // Confirming a booking blind to the nine dishes behind it is how a
    // kitchen gets ambushed.
    expect(card.order?.items).toHaveLength(1);
    expect(card.order?.items[0].nameSnapshot).toBe('Latte');
    expect(card.order?.items[0].quantity).toBe(2);
  });

  it('accepts the food when it accepts the booking, without cooking it', async () => {
    const { booking, order } = await arriveWithPreorder(at(4));

    await request(server())
      .post(`/reservations/${booking.id}/confirm`)
      .set('Authorization', `Bearer ${token}`)
      .expect(201);

    const after = await orderNow(order.id);
    // No longer a request nobody answered...
    expect(after.orderStatus).toBe('OPEN');
    // ...but the pass hears nothing for another few hours.
    expect(after.sentAt).toBeNull();
  });

  /// Rasul, 6 Dec 2026: the ticket came out the moment the till said yes.
  /// Saying yes agreed the lines, and the auto-printer prints agreed lines.
  it('does not send a preorder before the guests sit down, even at the door', async () => {
    const { booking, order } = await arriveWithPreorder(at(0.1));

    await request(server())
      .post(`/reservations/${booking.id}/confirm`)
      .set('Authorization', `Bearer ${token}`)
      .expect(201);
    // Both backstops run, as they would a minute later in the cafe.
    await fixture.app.get(PreordersService).sweep();
    await (fixture.app.get(AutoPrintService) as unknown as { sweep(): Promise<void> }).sweep();
    await new Promise((r) => setTimeout(r, 50));

    const after = await orderNow(order.id);
    expect(after.orderStatus).toBe('OPEN');
    expect(after.sentAt).toBeNull();
  });

  it('starts cooking as soon as the guests actually sit down', async () => {
    const { booking, order } = await arriveWithPreorder(at(4));
    await request(server())
      .post(`/reservations/${booking.id}/confirm`)
      .set('Authorization', `Bearer ${token}`)
      .expect(201);

    await request(server())
      .post(`/reservations/${booking.id}/seat`)
      .set('Authorization', `Bearer ${token}`)
      .expect(201);

    // Early or not, they are at the table — the clock stops mattering.
    expect((await orderNow(order.id)).orderStatus).toBe('SENT_TO_KITCHEN');
  });

  /// Saying yes to a booking used to put its order on the table there and
  /// then, so a table booked at ten in the morning read as taken all day.
  it('leaves the table alone when the booking is only confirmed', async () => {
    const { booking, order } = await arriveWithPreorder(at(4));

    await request(server())
      .post(`/reservations/${booking.id}/confirm`)
      .set('Authorization', `Bearer ${token}`)
      .expect(201);

    const after = await orderNow(order.id);
    expect(after.orderStatus).toBe('OPEN');
    expect(after.tableId).toBeNull();
    // The table itself is nobody's yet either.
    const table = await fixture.prisma.diningTable.findUniqueOrThrow({
      where: { id: world.assignedTableId },
    });
    expect(table.status).toBe('FREE');
  });

  it('puts the food on the table when the guests sit down', async () => {
    const { booking, order } = await arriveWithPreorder(at(4));
    await request(server())
      .post(`/reservations/${booking.id}/confirm`)
      .set('Authorization', `Bearer ${token}`)
      .expect(201);

    await request(server())
      .post(`/reservations/${booking.id}/seat`)
      .set('Authorization', `Bearer ${token}`)
      .expect(201);

    expect((await orderNow(order.id)).tableId).toBe(world.assignedTableId);
  });

  /// The table the booking ended up with, not the one it was given first.
  /// Moving a booking never moved the order, so the food stayed laid at a
  /// table the guests were not going to sit at.
  it('follows the booking if it changed tables while it waited', async () => {
    const { booking, order } = await arriveWithPreorder(at(4));
    await request(server())
      .post(`/reservations/${booking.id}/confirm`)
      .set('Authorization', `Bearer ${token}`)
      .expect(201);

    await request(server())
      .patch(`/reservations/${booking.id}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ tableId: world.otherTableId })
      .expect(200);
    await request(server())
      .post(`/reservations/${booking.id}/seat`)
      .set('Authorization', `Bearer ${token}`)
      .expect(201);

    expect((await orderNow(order.id)).tableId).toBe(world.otherTableId);
  });

  /// Seating is reached three ways — the till, a booking seated on the
  /// remote arriving by sync, the backstop — and the food goes out once.
  it('sends the food once, however often seating is heard', async () => {
    const { booking, order } = await arriveWithPreorder(at(4));
    await request(server())
      .post(`/reservations/${booking.id}/seat`)
      .set('Authorization', `Bearer ${token}`)
      .expect(201);
    const sentAt = (await orderNow(order.id)).sentAt;
    expect(sentAt).not.toBeNull();

    const preorders = fixture.app.get(PreordersService);
    const seated = await fixture.prisma.reservation.findUniqueOrThrow({ where: { id: booking.id } });
    await preorders.seatedElsewhere(seated);
    await preorders.sweep();

    expect((await orderNow(order.id)).sentAt).toEqual(sentAt);
  });

  /// The food was called off but the guests came anyway. They get a table;
  /// the cancelled order does not — it is not waiting on anyone.
  it('keeps a cancelled order off the table', async () => {
    const { booking, order } = await arriveWithPreorder(at(4));
    await request(server())
      .post(`/reservations/${booking.id}/confirm`)
      .set('Authorization', `Bearer ${token}`)
      .expect(201);
    await request(server())
      .post(`/orders/${order.id}/cancel`)
      .set('Authorization', `Bearer ${token}`)
      .send({ reason: 'Guest changed their mind' })
      .expect(201);

    await request(server())
      .post(`/reservations/${booking.id}/seat`)
      .set('Authorization', `Bearer ${token}`)
      .expect(201);

    const after = await orderNow(order.id);
    expect(after.orderStatus).toBe('CANCELLED');
    expect(after.tableId).toBeNull();
  });

  /// The box said the kitchen had been told — SENT_TO_KITCHEN, sentAt
  /// stamped — and the pass showed nothing. A line nobody has agreed to is
  /// left out of the queue, and a preorder arrives from the remote with none
  /// of its lines agreed to.
  it('puts the food on the pass, not just in the database', async () => {
    const { booking, order } = await arriveWithPreorder(at(4));

    await request(server())
      .post(`/reservations/${booking.id}/seat`)
      .set('Authorization', `Bearer ${token}`)
      .expect(201);

    const after = await orderNow(order.id);
    expect(after.orderStatus).toBe('SENT_TO_KITCHEN');

    const queue = await request(server())
      .get('/kitchen/queue')
      .set('Authorization', `Bearer ${fixture.tokenFor(world.kitchenCtx)}`)
      .expect(200);
    expect(queue.body).toHaveLength(1);
    expect((queue.body as { items: unknown[] }[])[0].items).toHaveLength(1);
  });

  it('seating, not accepting, is what agrees its food', async () => {
    const { booking, order } = await arriveWithPreorder(at(4));
    const line = () => fixture.prisma.orderItem.findFirstOrThrow({ where: { orderId: order.id } });

    await request(server())
      .post(`/reservations/${booking.id}/confirm`)
      .set('Authorization', `Bearer ${token}`)
      .expect(201);
    // An agreed, unprinted line is exactly what the auto-printer prints.
    expect((await line()).lockedAt).toBeNull();

    await request(server())
      .post(`/reservations/${booking.id}/seat`)
      .set('Authorization', `Bearer ${token}`)
      .expect(201);
    expect((await line()).lockedAt).toBeInstanceOf(Date);
  });

  /// The cafe admin seats a booking on the remote; the booking and its order
  /// reach the box by sync, and the box sends the food from there.
  it('sends the food when the booking was seated on the remote', async () => {
    const { booking, order } = await arriveWithPreorder(at(4));
    await fixture.prisma.order.update({ where: { id: order.id }, data: { orderStatus: 'OPEN' } });
    const seated = await fixture.prisma.reservation.update({
      where: { id: booking.id },
      data: { status: 'SEATED' },
    });

    await fixture.app.get(PreordersService).seatedElsewhere(seated);

    const after = await orderNow(order.id);
    expect(after.orderStatus).toBe('SENT_TO_KITCHEN');
    expect(after.tableId).toBe(world.assignedTableId);
  });

  /// The backstop never wakes old bookings: the day a box is updated must not
  /// print last week's seated preorders.
  it('leaves a seated booking from days ago alone', async () => {
    const { booking, order } = await arriveWithPreorder(at(-48));
    await fixture.prisma.order.update({ where: { id: order.id }, data: { orderStatus: 'OPEN' } });
    await fixture.prisma.reservation.update({ where: { id: booking.id }, data: { status: 'SEATED' } });

    await fixture.app.get(PreordersService).sweep();

    expect((await orderNow(order.id)).sentAt).toBeNull();
  });

  it('cancels the food with the booking', async () => {
    const { booking, order } = await arriveWithPreorder();

    await request(server())
      .post(`/reservations/${booking.id}/cancel`)
      .set('Authorization', `Bearer ${token}`)
      .send({ reason: 'Гость передумал' })
      .expect(201);

    const after = await orderNow(order.id);
    expect(after.orderStatus).toBe('CANCELLED');
    expect(after.cancelledReason).toBe('Гость передумал');
  });

  it('drops the food when nobody comes', async () => {
    const { booking, order } = await arriveWithPreorder();
    await request(server())
      .post(`/reservations/${booking.id}/confirm`)
      .set('Authorization', `Bearer ${token}`)
      .expect(201);

    await request(server())
      .post(`/reservations/${booking.id}/no-show`)
      .set('Authorization', `Bearer ${token}`)
      .expect(201);

    expect((await orderNow(order.id)).orderStatus).toBe('CANCELLED');
  });

  it('keeps a booking a guest made from home, with the guest on it', async () => {
    // The remote server started sending this column; without it here the whole
    // replication batch behind the booking fails to land.
    const customer = await fixture.prisma.appCustomer.create({
      data: { phone: '+99365999999', name: 'Maral' },
    });
    const booking = await fixture.prisma.reservation.create({
      data: {
        branchId: world.branchId,
        customerNameSnapshot: 'Maral',
        customerPhoneSnapshot: '+99365999999',
        reservedFor: new Date(at(3)),
        status: 'PENDING',
        createdBy: null,
        appCustomerId: customer.id,
      },
    });

    expect(booking.appCustomerId).toBe(customer.id);
    expect((await list()).some((b) => b.id === booking.id)).toBe(true);
  });

  it('names no hour for the kitchen: it hears at seating', async () => {
    const { booking } = await arriveWithPreorder(at(4));
    await request(server())
      .post(`/reservations/${booking.id}/confirm`)
      .set('Authorization', `Bearer ${token}`)
      .expect(201);

    const [card] = (await list()) as unknown as { preorderDueAt: string | null }[];
    expect(card.preorderDueAt).toBeNull();
  });

  it('promises nothing for a booking with no food behind it', async () => {
    await book();

    const [card] = (await list()) as unknown as { preorderDueAt: string | null }[];
    expect(card.preorderDueAt).toBeNull();
  });
  describe('preorder taken at the till', () => {
    const preorder = (id: string, body: { add?: unknown[]; remove?: string[] }) =>
      request(server())
        .post(`/reservations/${id}/preorder`)
        .set('Authorization', `Bearer ${token}`)
        .send(body);

    it('adds dishes to a booking and holds them till the guests sit', async () => {
      const { body: booking } = await book({ tableId: world.assignedTableId }).expect(201);
      const res = await preorder(booking.id, { add: [{ itemType: 'DISH', dishId: world.dishId, quantity: 2 }] }).expect(201);
      expect(res.body.order.items).toHaveLength(1);
      const order = await orderNow(res.body.order.id);
      expect(order.tableId).toBeNull();
      expect(order.sentAt).toBeNull();
      const items = await fixture.prisma.orderItem.findMany({ where: { orderId: order.id } });
      expect(items.every((i) => i.lockedAt === null)).toBe(true);

      await request(server())
        .post(`/reservations/${booking.id}/seat`)
        .set('Authorization', `Bearer ${token}`)
        .expect(201);
      const seated = await orderNow(order.id);
      expect(seated.tableId).toBe(world.assignedTableId);
      expect(seated.orderStatus).toBe('SENT_TO_KITCHEN');
    });

    it('adds to the same order, takes lines off, and drops it when empty', async () => {
      const { body: booking } = await book().expect(201);
      const first = await preorder(booking.id, { add: [{ itemType: 'DISH', dishId: world.dishId }] }).expect(201);
      const second = await preorder(booking.id, { add: [{ itemType: 'DISH', dishId: world.altDishId, quantity: 3 }] }).expect(201);
      expect(second.body.order.id).toBe(first.body.order.id);
      expect(second.body.order.items).toHaveLength(2);

      const firstLine = first.body.order.items[0].id;
      const third = await preorder(booking.id, { remove: [firstLine] }).expect(201);
      expect(third.body.order.items).toHaveLength(1);

      const off = await preorder(booking.id, { remove: [third.body.order.items[0].id] }).expect(201);
      expect(off.body.order).toBeNull();
      expect((await orderNow(first.body.order.id)).orderStatus).toBe('CANCELLED');
    });

    it('adds to a preorder that came from the website', async () => {
      const { booking, order } = await arriveWithPreorder();
      const res = await preorder(booking.id, { add: [{ itemType: 'DISH', dishId: world.altDishId }] }).expect(201);
      expect(res.body.order.id).toBe(order.id);
      expect(res.body.order.items).toHaveLength(2);
    });

    it('cancels the food with the booking', async () => {
      const { body: booking } = await book().expect(201);
      const res = await preorder(booking.id, { add: [{ itemType: 'DISH', dishId: world.dishId }] }).expect(201);
      await request(server())
        .post(`/reservations/${booking.id}/cancel`)
        .set('Authorization', `Bearer ${token}`)
        .send({ reason: 'x' })
        .expect(201);
      expect((await orderNow(res.body.order.id)).orderStatus).toBe('CANCELLED');
    });
  });
});

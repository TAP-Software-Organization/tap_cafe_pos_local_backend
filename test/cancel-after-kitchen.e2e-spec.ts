import request from 'supertest';
import { AppFixture } from './app-fixture';
import { FakePrinter } from './fake-printer';
import { TestWorld, buildWorld } from './seed-fixture';

/// Отмена заказа, который уже ушёл на кухню (4 Dec 2026).
///
/// Три вещи: касса отменяет такой заказ только в окне филиала (по умолчанию
/// 5 минут от отправки), дальше — только администратор; кухня получает
/// стоп-тикет на весь заказ, а не теряет его молча; экран кухни, если
/// попросит, видит заказ отменённым, а не исчезнувшим.
describe('cancelling an order the kitchen already has', () => {
  const fixture = new AppFixture();
  const printer = new FakePrinter();
  let world: TestWorld;
  let cashierToken: string;
  let kitchenToken: string;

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
    printer.reset();
    world = await buildWorld(fixture.prisma);
    cashierToken = fixture.tokenFor(world.cashierCtx);
    kitchenToken = fixture.tokenFor(world.kitchenCtx);
  });

  const server = () => fixture.app.getHttpServer();

  /// The world's cashier holds settings.manage, like every role there. A
  /// cashier as the real seed has them does not — take it away here.
  const cashierIsNotAdmin = async () => {
    const permission = await fixture.prisma.permission.findUniqueOrThrow({
      where: { name: 'settings.manage' },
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
  };

  const sentOrder = async (orderType: 'DINE_IN' | 'TAKEAWAY' | 'DELIVERY' = 'DINE_IN') => {
    const created = await request(server())
      .post('/orders')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        orderType,
        ...(orderType === 'DINE_IN' ? { tableId: world.assignedTableId } : {}),
        ...(orderType === 'DELIVERY'
          ? { deliveryAddress: 'Ashgabat, Street 1' }
          : {}),
        items: [
          { itemType: 'DISH', dishId: world.dishId, quantity: 2 },
          { itemType: 'DISH', dishId: world.altDishId, quantity: 1 },
        ],
      })
      .expect(201);
    const id = created.body.id as string;
    await request(server())
      .post(`/orders/${id}/send-to-kitchen`)
      .set('Authorization', `Bearer ${cashierToken}`)
      .expect(201);
    return id;
  };

  /// Pretend the kitchen got it [minutes] ago.
  const sentMinutesAgo = (id: string, minutes: number) =>
    fixture.prisma.order.update({
      where: { id },
      data: { sentAt: new Date(Date.now() - minutes * 60_000) },
    });

  const cancel = (id: string, reason = 'Гость передумал') =>
    request(server())
      .post(`/orders/${id}/cancel`)
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ reason });

  describe('the window', () => {
    beforeEach(cashierIsNotAdmin);

    it('lets a cashier cancel within five minutes of the kitchen', async () => {
      const id = await sentOrder();
      await sentMinutesAgo(id, 4);

      const res = await cancel(id).expect(201);
      expect(res.body.orderStatus).toBe('CANCELLED');
    });

    it('refuses a cashier after the window, and says why', async () => {
      const id = await sentOrder();
      await sentMinutesAgo(id, 6);

      const res = await cancel(id).expect(403);
      expect(res.body.message).toContain('5 мин');
      const order = await fixture.prisma.order.findUniqueOrThrow({ where: { id } });
      expect(order.orderStatus).not.toBe('CANCELLED');
    });

    it('follows the branch setting', async () => {
      // Written directly: this cashier was just stripped of settings.manage.
      await fixture.prisma.branch.update({
        where: { id: world.branchId },
        data: { kitchenCancelMinutes: 15 },
      });
      const id = await sentOrder();
      await sentMinutesAgo(id, 10);

      await cancel(id).expect(201);
    });

    it('with a window of zero, only an admin cancels after the kitchen', async () => {
      await fixture.prisma.branch.update({
        where: { id: world.branchId },
        data: { kitchenCancelMinutes: 0 },
      });
      const id = await sentOrder();
      await sentMinutesAgo(id, 1);

      await cancel(id).expect(403);
    });

    it('does not apply before the kitchen has it', async () => {
      const created = await request(server())
        .post('/orders')
        .set('Authorization', `Bearer ${cashierToken}`)
        .send({
          orderType: 'TAKEAWAY',
          items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
        })
        .expect(201);
      await fixture.prisma.order.update({
        where: { id: created.body.id },
        data: { createdAt: new Date(Date.now() - 60 * 60_000) },
      });

      await cancel(created.body.id as string).expect(201);
    });

    it('does not apply to a delivery the guest did not take', async () => {
      const id = await sentOrder('DELIVERY');
      await sentMinutesAgo(id, 90);

      await cancel(id, 'Клиент не взял заказ').expect(201);
    });
  });

  it('a branch admin cancels after the window', async () => {
    // The world's cashier keeps settings.manage here — the admin's right.
    const id = await sentOrder();
    await sentMinutesAgo(id, 60);

    await cancel(id).expect(201);
  });

  it('the setting reads back and refuses nonsense', async () => {
    const read = await request(server())
      .get('/settings')
      .set('Authorization', `Bearer ${cashierToken}`)
      .expect(200);
    expect(read.body.kitchenCancelMinutes).toBe(5);

    const saved = await request(server())
      .patch('/settings')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ kitchenCancelMinutes: 10 })
      .expect(200);
    expect(saved.body.kitchenCancelMinutes).toBe(10);

    await request(server())
      .patch('/settings')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ kitchenCancelMinutes: -1 })
      .expect(400);
  });

  describe('the stop ticket', () => {
    beforeEach(() =>
      fixture.prisma.kitchenStation.update({
        where: { id: world.stationId },
        data: { printerIp: '127.0.0.1', printerPort: printer.port, language: 'ru' },
      }),
    );

    it('prints the whole order as cancelled, with the reason', async () => {
      const id = await sentOrder();
      printer.reset();

      await cancel(id, 'Гость ушёл').expect(201);

      const paper = printer.printedText;
      expect(paper).toContain('ОТМЕНА');
      expect(paper).toContain('ЗАКАЗ ОТМЕНЁН');
      expect(paper).toContain('НЕ ГОТОВИТЬ');
      expect(paper).toContain('Гость ушёл');
      // Both lines, so the cook can match them against the order ticket.
      expect(paper).toMatch(/│ Латте +│ +2 │/);
      expect(paper).toMatch(/│ Эспрессо +│ +1 │/);
    });

    it('prints nothing for an order the kitchen never had', async () => {
      const created = await request(server())
        .post('/orders')
        .set('Authorization', `Bearer ${cashierToken}`)
        .send({
          orderType: 'TAKEAWAY',
          items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
        })
        .expect(201);

      await cancel(created.body.id as string).expect(201);

      expect(printer.printedText).not.toContain('ОТМЕНА');
    });

    it('a station on screen gets no paper', async () => {
      await fixture.prisma.kitchenStation.update({
        where: { id: world.stationId },
        data: { ticketMode: 'SCREEN' },
      });
      const id = await sentOrder();
      printer.reset();

      await cancel(id).expect(201);

      expect(printer.printedText).not.toContain('ОТМЕНА');
    });

    it('a dead printer does not stop the cancellation', async () => {
      const id = await sentOrder();
      await fixture.prisma.kitchenStation.update({
        where: { id: world.stationId },
        data: { printerIp: '127.0.0.1', printerPort: 1 },
      });

      const res = await cancel(id).expect(201);
      expect(res.body.orderStatus).toBe('CANCELLED');
    });
  });

  describe('on the kitchen screen', () => {
    const queue = async (includeCancelled?: boolean) => {
      const res = await request(server())
        .get('/kitchen/queue')
        .query(includeCancelled === undefined ? {} : { includeCancelled })
        .set('Authorization', `Bearer ${kitchenToken}`)
        .expect(200);
      return res.body as {
        id: string;
        cancelled: boolean;
        cancelReason: string | null;
        items: {
          id: string;
          cancelled: boolean;
          cancelReason: string | null;
          cancelNote: string | null;
        }[];
      }[];
    };

    it('an old screen still just loses the cancelled order', async () => {
      const id = await sentOrder();
      await cancel(id).expect(201);

      expect((await queue()).find((t) => t.id === id)).toBeUndefined();
    });

    it('a screen that asks sees it cancelled, with the reason', async () => {
      const id = await sentOrder();
      await cancel(id, 'Гость ушёл').expect(201);

      const ticket = (await queue(true)).find((t) => t.id === id);
      expect(ticket).toBeDefined();
      expect(ticket!.cancelled).toBe(true);
      expect(ticket!.cancelReason).toBe('Гость ушёл');
      expect(ticket!.items).toHaveLength(2);
    });

    it('a live order reads as not cancelled', async () => {
      const id = await sentOrder();

      const ticket = (await queue(true)).find((t) => t.id === id);
      expect(ticket!.cancelled).toBe(false);
      expect(ticket!.items.every((i) => !i.cancelled)).toBe(true);
    });

    it('drops off once the cancellation is old news', async () => {
      const id = await sentOrder();
      await cancel(id).expect(201);
      await fixture.prisma.order.update({
        where: { id },
        data: { cancelledAt: new Date(Date.now() - 11 * 60_000) },
      });

      expect((await queue(true)).find((t) => t.id === id)).toBeUndefined();
    });

    it('a single line taken off shows struck out, not gone', async () => {
      const id = await sentOrder();
      const order = await fixture.prisma.order.findUniqueOrThrow({
        where: { id },
        include: { items: { orderBy: { sortOrder: 'asc' } } },
      });
      const [first] = order.items;
      await request(server())
        .post(`/orders/${id}/items/${first.id}/cancel`)
        .set('Authorization', `Bearer ${cashierToken}`)
        .send({ chargeGuest: false })
        .expect(201);

      const old = (await queue()).find((t) => t.id === id)!;
      expect(old.items.map((i) => i.id)).not.toContain(first.id);

      const ticket = (await queue(true)).find((t) => t.id === id)!;
      expect(ticket.cancelled).toBe(false);
      const line = ticket.items.find((i) => i.id === first.id);
      expect(line?.cancelled).toBe(true);
    });

    /// Станции с экраном бумага об отмене не приходит — её и не печатают,
    /// — поэтому причина должна дойти до повара очередью. Иначе блюдо
    /// просто зачёркивается, и тот, кто его уже готовит, не знает, почему.
    it('says why the line came off, in the cashier\'s words', async () => {
      const id = await sentOrder();
      const order = await fixture.prisma.order.findUniqueOrThrow({
        where: { id },
        include: { items: { orderBy: { sortOrder: 'asc' } } },
      });
      const [first, second] = order.items;
      await request(server())
        .post(`/orders/${id}/items/${first.id}/cancel`)
        .set('Authorization', `Bearer ${cashierToken}`)
        .send({ chargeGuest: false, reason: 'TOO_SLOW', note: 'гость ушёл не дождавшись' })
        .expect(201);

      const ticket = (await queue(true)).find((t) => t.id === id)!;
      const line = ticket.items.find((i) => i.id === first.id)!;
      expect(line.cancelReason).toBe('TOO_SLOW');
      expect(line.cancelNote).toBe('гость ушёл не дождавшись');

      // У живой строки причины нет: пустое поле честнее старой записи.
      const alive = ticket.items.find((i) => i.id === second.id)!;
      expect(alive.cancelReason).toBeNull();
      expect(alive.cancelNote).toBeNull();
    });
  });
});

import { AddressInfo } from 'net';
import request from 'supertest';
import { Socket, io } from 'socket.io-client';
import { AutoPrintService } from '../src/modules/kitchen/auto-print.service';
import { KitchenService } from '../src/modules/kitchen/kitchen.service';
import { KitchenScreensService } from '../src/modules/realtime/kitchen-screens.service';
import { AppFixture } from './app-fixture';
import { FakePrinter } from './fake-printer';
import { TestWorld, buildWorld } from './seed-fixture';

/// Экран кухни вместо бумаги (9 дек 2026, как в iiko).
///
/// Станцию выбирают на экране — и всё: никакого IP планшета в кабинете. Пока
/// экран станции открыт, тикет на новый заказ ей не печатается; «готово» на
/// экране печатает чек подачи. Экран пропал — снова бумага, и то, что он не
/// успел взять, печатается, чтобы заказ не потерялся.
describe('kitchen screen instead of paper', () => {
  const fixture = new AppFixture();
  const grillPrinter = new FakePrinter();
  const passPrinter = new FakePrinter();
  let world: TestWorld;
  let token: string;
  let autoPrint: AutoPrintService;
  let kitchen: KitchenService;
  let screens: KitchenScreensService;
  let passId: string;
  let passScreenId: string;
  const sockets: Socket[] = [];

  beforeAll(async () => {
    // Чек подачи печатается только по flushServeSlips — тест сам решает когда.
    process.env.KITCHEN_SERVE_SLIP_DELAY_MS = '600000';
    await fixture.start();
    await grillPrinter.start();
    await passPrinter.start();
  });

  afterAll(async () => {
    delete process.env.KITCHEN_SERVE_SLIP_DELAY_MS;
    await grillPrinter.stop();
    await passPrinter.stop();
    await fixture.stop();
  });

  beforeEach(async () => {
    await fixture.reset();
    grillPrinter.reset();
    passPrinter.reset();
    world = await buildWorld(fixture.prisma);
    token = fixture.tokenFor(world.cashierCtx);
    autoPrint = fixture.app.get(AutoPrintService);
    kitchen = fixture.app.get(KitchenService);
    screens = fixture.app.get(KitchenScreensService);
    screens.graceMs = 20_000;

    await fixture.prisma.kitchenStation.update({
      where: { id: world.stationId },
      data: {
        name: 'Grill',
        language: 'ru',
        printerIp: '127.0.0.1',
        printerPort: grillPrinter.port,
      },
    });
    passId = (
      await fixture.prisma.kitchenStation.create({
        data: {
          branchId: world.branchId,
          name: 'Razdaca stol',
          language: 'ru',
          printerIp: '127.0.0.1',
          printerPort: passPrinter.port,
          printsAll: true,
        },
      })
    ).id;
    // Как у Lounge Bar: экран раздачи — отдельная станция «Экран» с флагом
    // «все блюда», бумаги не получает.
    passScreenId = (
      await fixture.prisma.kitchenStation.create({
        data: {
          branchId: world.branchId,
          name: 'razdaca ekran',
          ticketMode: 'SCREEN',
          printsAll: true,
        },
      })
    ).id;
  });

  afterEach(async () => {
    for (const s of sockets.splice(0)) s.disconnect();
    // Отключённые сокеты оставляют станции «живыми» на grace — сбросить.
    screens.graceMs = 0;
    await waitFor(() => !screens.isLive(world.stationId));
  });

  const api = () => request(fixture.app.getHttpServer());
  const auth = (r: request.Test) => r.set('Authorization', `Bearer ${token}`);

  async function waitFor(check: () => boolean | Promise<boolean>, ms = 5_000): Promise<void> {
    const until = Date.now() + ms;
    while (!(await check())) {
      if (Date.now() > until) throw new Error('timed out');
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  /// Экран кухни, который выбрал станцию — так подключается приложение 1.1.3.
  async function screenOn(stationId: string | null): Promise<Socket> {
    const { port } = fixture.app.getHttpServer().address() as AddressInfo;
    const socket = io(`http://127.0.0.1:${port}`, {
      transports: ['websocket'],
      forceNew: true,
      auth: { role: 'kitchen', ...(stationId ? { stationId } : {}) },
    });
    sockets.push(socket);
    await new Promise<void>((resolve, reject) => {
      socket.on('connect', () => resolve());
      socket.on('connect_error', reject);
    });
    if (stationId) await waitFor(() => screens.isLive(stationId));
    return socket;
  }

  /// Заказ за столом. С [takeaway] — навынос: два заказа за одним столом
  /// сливаются в один, а тесту иногда нужны два разных.
  async function place(quantity = 2, takeaway = false): Promise<string> {
    const res = await auth(api().post('/orders'))
      .send({
        ...(takeaway
          ? { orderType: 'TAKEAWAY' }
          : { orderType: 'DINE_IN', tableId: world.assignedTableId }),
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity }],
      })
      .expect(201);
    await autoPrint.flush(res.body.id);
    return res.body.id;
  }

  const lineOf = async (orderId: string) =>
    (await fixture.prisma.orderItem.findFirstOrThrow({ where: { orderId } })).id;

  const setStatus = (itemId: string, status: string) =>
    api().patch(`/public/kitchen/items/${itemId}/status`).send({ status }).expect(200);

  type Line = { id: string; viewOnly: boolean; stationId: string };
  const queue = async (query: Record<string, string>) => {
    const res = await api().get('/public/kitchen/queue').query(query).expect(200);
    return (res.body as { id: string; items: Line[] }[]).flatMap((t) => t.items);
  };

  describe('the pass screen', () => {
    it('sees every dish from paper stations, and may mark it ready itself', async () => {
      const orderId = await place();
      // Приложение 1.1.2 не шлёт includeShared — и раньше экран раздачи стоял пустым.
      const lines = await queue({ stationId: passScreenId });
      expect(lines).toHaveLength(1);
      expect(lines[0].viewOnly).toBe(false);

      await setStatus(lines[0].id, 'READY');
      const order = await fixture.prisma.order.findUniqueOrThrow({ where: { id: orderId } });
      expect(order.orderStatus).toBe('READY');
    });

    it('only looks on at a dish whose own station has a screen', async () => {
      await fixture.prisma.kitchenStation.update({
        where: { id: world.stationId },
        data: { ticketMode: 'SCREEN' },
      });
      await place();
      // Старому экрану такую строку не показываем: он не умеет «только смотреть».
      expect(await queue({ stationId: passScreenId })).toHaveLength(0);
      const shared = await queue({ stationId: passScreenId, includeShared: 'true' });
      expect(shared).toHaveLength(1);
      expect(shared[0].viewOnly).toBe(true);
    });

    it('is not repeated on a screen that shows every station', async () => {
      await place();
      const all = await queue({ includeShared: 'true' });
      expect(all.map((l) => l.stationId)).toEqual([world.stationId]);
    });
  });

  describe('a station whose screen is open', () => {
    it('gets its orders on screen with no address set up, and no paper', async () => {
      await screenOn(world.stationId);
      const orderId = await place();

      expect(grillPrinter.printedText).toBe('');
      // Раздача — без экрана, ей бумага как всегда.
      expect(passPrinter.printedText).toMatch(/│ Латте +│ +2 │/);
      const lines = await queue({ stationId: world.stationId });
      expect(lines).toHaveLength(1);
      // Строка считается выданной кухне: повторных попыток печати не будет.
      const item = await fixture.prisma.orderItem.findFirstOrThrow({ where: { orderId } });
      expect(item.printedAt).not.toBeNull();
    });

    it('prints a serve slip on the pass printer when the cook says ready', async () => {
      await screenOn(world.stationId);
      const orderId = await place();
      passPrinter.reset();

      await setStatus(await lineOf(orderId), 'READY');
      expect(await kitchen.flushServeSlips()).toBe(1);
      await waitFor(() => passPrinter.printedText.includes('К ПОДАЧЕ'));

      const slip = passPrinter.printedText;
      expect(slip).toContain('К ПОДАЧЕ');
      expect(slip).toMatch(/│ Латте +│ +2 │/);
      expect(slip).toContain('Готово: Grill');
      expect(slip).toMatch(/Стол: /);
      expect(grillPrinter.printedText).toBe('');

      // «Готово» второй раз — второго чека нет.
      await setStatus(await lineOf(orderId), 'READY');
      expect(await kitchen.flushServeSlips()).toBe(0);
    });

    it('gathers several dishes put up at once into one slip', async () => {
      await screenOn(world.stationId);
      const res = await auth(api().post('/orders'))
        .send({
          orderType: 'TAKEAWAY',
          items: [
            { itemType: 'DISH', dishId: world.dishId, quantity: 1 },
            { itemType: 'DISH', dishId: world.altDishId, quantity: 3 },
          ],
        })
        .expect(201);
      await autoPrint.flush(res.body.id);
      passPrinter.reset();

      const items = await fixture.prisma.orderItem.findMany({ where: { orderId: res.body.id } });
      for (const item of items) await setStatus(item.id, 'READY');
      expect(await kitchen.flushServeSlips()).toBe(1);
      await waitFor(() => passPrinter.printedText.includes('К ПОДАЧЕ'));
      expect(passPrinter.printedText).toMatch(/│ Латте +│ +1 │/);
      expect(passPrinter.printedText).toMatch(/│ Эспрессо +│ +3 │/);
      expect(passPrinter.printedText.split('К ПОДАЧЕ').length - 1).toBe(1);
      expect(passPrinter.printedText).toContain('С СОБОЙ');
    });

    it('prints the slip on its own printer when there is no pass printer', async () => {
      await fixture.prisma.kitchenStation.update({ where: { id: passId }, data: { isActive: false } });
      await screenOn(world.stationId);
      const orderId = await place();
      expect(grillPrinter.printedText).toBe('');

      await setStatus(await lineOf(orderId), 'READY');
      expect(await kitchen.flushServeSlips()).toBe(1);
      await waitFor(() => grillPrinter.printedText.includes('К ПОДАЧЕ'));
      expect(grillPrinter.printedText).toMatch(/│ Латте +│ +2 │/);
    });

    it('follows a screen that switches to another station', async () => {
      const socket = await screenOn(null);
      expect(screens.isLive(world.stationId)).toBe(false);
      socket.emit('kitchen-station', { stationId: world.stationId });
      await waitFor(() => screens.isLive(world.stationId));

      await place();
      expect(grillPrinter.printedText).toBe('');
    });
  });

  describe('a station with no screen', () => {
    it('prints as it always did, and «ready» prints no slip', async () => {
      const orderId = await place();
      expect(grillPrinter.printedText).toMatch(/│ Латте +│ +2 │/);
      passPrinter.reset();
      grillPrinter.reset();

      await setStatus(await lineOf(orderId), 'READY');
      expect(await kitchen.flushServeSlips()).toBe(0);
      expect(passPrinter.printedText).toBe('');
      expect(grillPrinter.printedText).toBe('');
    });

    it('keeps «printer + screen» on paper with a screen open', async () => {
      await fixture.prisma.kitchenStation.update({
        where: { id: world.stationId },
        data: { ticketMode: 'BOTH' },
      });
      await screenOn(world.stationId);
      const orderId = await place();
      expect(grillPrinter.printedText).toMatch(/│ Латте +│ +2 │/);
      passPrinter.reset();

      await setStatus(await lineOf(orderId), 'READY');
      expect(await kitchen.flushServeSlips()).toBe(0);
    });
  });

  describe('when the screen goes away', () => {
    it('prints new orders on paper again', async () => {
      const socket = await screenOn(world.stationId);
      screens.graceMs = 50;
      socket.disconnect();
      await waitFor(() => !screens.isLive(world.stationId));

      await place();
      expect(grillPrinter.printedText).toMatch(/│ Латте +│ +2 │/);
    });

    it('puts on paper what the screen had not taken yet', async () => {
      const socket = await screenOn(world.stationId);
      const waiting = await place(2, true);
      const taken = await place(4, true);
      await setStatus(await lineOf(taken), 'COOKING');
      expect(grillPrinter.printedText).toBe('');

      screens.graceMs = 50;
      socket.disconnect();
      await waitFor(() => /│ Латте +│ +2 │/.test(grillPrinter.printedText));
      // Взятое поваром кухня уже знает — его не печатаем.
      expect(grillPrinter.printedText).not.toMatch(/│ Латте +│ +4 │/);
      expect(waiting).toBeDefined();
    });

    it('rides out a short drop without paper', async () => {
      const socket = await screenOn(world.stationId);
      screens.graceMs = 1_000;
      await place();
      socket.disconnect();
      await screenOn(world.stationId);
      await new Promise((r) => setTimeout(r, 1_200));
      expect(grillPrinter.printedText).toBe('');
    });
  });
});

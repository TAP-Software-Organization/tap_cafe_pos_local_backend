import request from 'supertest';
import { AutoPrintService } from '../src/modules/kitchen/auto-print.service';
import { AppFixture } from './app-fixture';
import { FakePrinter } from './fake-printer';
import { TestWorld, buildWorld } from './seed-fixture';

/// Стол раздачи, чек курьеру, QR только для гостя без аккаунта, состав блюда
/// для кассира (5 декабря).
describe('the pass, the courier slip and the bill QR', () => {
  const fixture = new AppFixture();
  const barPrinter = new FakePrinter();
  const passPrinter = new FakePrinter();
  const tillPrinter = new FakePrinter();
  let world: TestWorld;
  let token: string;
  let autoPrint: AutoPrintService;
  let passId: string;

  beforeAll(async () => {
    await fixture.start();
    await barPrinter.start();
    await passPrinter.start();
    await tillPrinter.start();
  });

  afterAll(async () => {
    await barPrinter.stop();
    await passPrinter.stop();
    await tillPrinter.stop();
    await fixture.stop();
  });

  beforeEach(async () => {
    await fixture.reset();
    barPrinter.reset();
    passPrinter.reset();
    tillPrinter.reset();
    world = await buildWorld(fixture.prisma);
    token = fixture.tokenFor(world.cashierCtx);
    autoPrint = fixture.app.get(AutoPrintService);

    await fixture.prisma.kitchenStation.update({
      where: { id: world.stationId },
      data: { name: 'Bar', printerIp: '127.0.0.1', printerPort: barPrinter.port },
    });
    passId = (
      await fixture.prisma.kitchenStation.create({
        data: {
          branchId: world.branchId,
          name: 'Pass',
          printerIp: '127.0.0.1',
          printerPort: passPrinter.port,
          printsAll: true,
        },
      })
    ).id;
    await fixture.prisma.branch.update({
      where: { id: world.branchId },
      data: {
        receiptPrinterIp: '127.0.0.1',
        receiptPrinterPort: tillPrinter.port,
        receiptPrinterLanguage: 'ru',
      },
    });
  });

  const api = () => request(fixture.app.getHttpServer());
  const auth = (r: request.Test) => r.set('Authorization', `Bearer ${token}`);

  async function place(body: Record<string, unknown>): Promise<string> {
    const res = await auth(api().post('/orders'))
      .send({ items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 2 }], ...body })
      .expect(201);
    await autoPrint.flush(res.body.id);
    return res.body.id;
  }

  // The slip goes out beside the kitchen's paper, not in its way.
  const settle = () => new Promise((resolve) => setTimeout(resolve, 300));

  describe('the pass', () => {
    it('gets every dish, as well as the station that cooks it', async () => {
      const id = await place({ orderType: 'DINE_IN', tableId: world.assignedTableId });

      expect(barPrinter.printedText).toMatch(/│ Latte +│ +2 │/);
      expect(passPrinter.printedText).toMatch(/│ Latte +│ +2 │/);
      const order = await fixture.prisma.order.findUniqueOrThrow({
        where: { id },
        include: { items: true },
      });
      expect(order.items[0].printedAt).not.toBeNull();
      // The line stays the cooking station's.
      expect(order.items[0].kitchenStationId).toBe(world.stationId);
    });

    it('shows the pass screen every line, for looking only when its station has a screen', async () => {
      await fixture.prisma.kitchenStation.update({
        where: { id: world.stationId },
        data: { ticketMode: 'BOTH' },
      });
      await place({ orderType: 'DINE_IN', tableId: world.assignedTableId });
      const res = await api()
        .get(`/public/kitchen/queue?stationId=${passId}&includeShared=true`)
        .expect(200);
      const lines = res.body.flatMap((t: { items: { viewOnly: boolean }[] }) => t.items);
      expect(lines.length).toBeGreaterThan(0);
      expect(lines.every((l: { viewOnly: boolean }) => l.viewOnly)).toBe(true);
    });

    /// Lounge Bar, 9 дек 2026: станции печатают на бумагу, экран только на
    /// раздаче. «Готово» тогда сказать больше некому — раздача говорит сама.
    it('lets the pass screen mark ready a dish whose station is on paper', async () => {
      await place({ orderType: 'DINE_IN', tableId: world.assignedTableId });
      const res = await api().get(`/public/kitchen/queue?stationId=${passId}`).expect(200);
      const lines = res.body.flatMap((t: { items: { viewOnly: boolean }[] }) => t.items);
      expect(lines).toHaveLength(1);
      expect(lines[0].viewOnly).toBe(false);
    });

    it('a switched-off pass gets nothing', async () => {
      await fixture.prisma.kitchenStation.update({ where: { id: passId }, data: { isActive: false } });
      await place({ orderType: 'DINE_IN', tableId: world.assignedTableId });
      expect(barPrinter.printedText).toMatch(/│ Latte +│ +2 │/);
      expect(passPrinter.printedText).toBe('');
    });

    it('does not get what only the bar makes (Lounge Bar, 6 Dec 2026)', async () => {
      await fixture.prisma.kitchenStation.update({ where: { id: world.stationId }, data: { isBar: true } });
      await place({ orderType: 'DINE_IN', tableId: world.assignedTableId });
      expect(barPrinter.printedText).toMatch(/│ Latte +│ +2 │/);
      expect(passPrinter.printedText).toBe('');
    });

    it('takes the bar flag from the station editor', async () => {
      const res = await auth(api().patch(`/kitchen/stations/${world.stationId}`))
        .send({ isBar: true })
        .expect(200);
      expect(res.body.isBar).toBe(true);
    });

    it('takes the flag from the station editor', async () => {
      const res = await auth(api().patch(`/kitchen/stations/${world.stationId}`))
        .send({ printsAll: true })
        .expect(200);
      expect(res.body.printsAll).toBe(true);
    });
  });

  describe('the courier slip', () => {
    it('prints once on the till printer, address and phone in large type', async () => {
      const id = await place({
        orderType: 'DELIVERY',
        customerName: 'Maral',
        customerPhone: '+99365111222',
        deliveryAddress: 'Oguzhan 12',
      });
      await settle();

      const slip = tillPrinter.printedText;
      expect(slip).toContain('КУРЬЕР #');
      expect(slip).toContain('+99365111222');
      expect(slip).toContain('Oguzhan 12');
      // Чек курьера — не кухонный тикет: в нём строка «2 Латте», без рамки.
      expect(slip).toContain('2 Латте');
      expect(slip).toContain('ВЗЯТЬ С КЛИЕНТА');
      expect(slip).toContain('ДАТЬ РЕСТОРАНУ');
      // Phone and address are double width and height.
      expect(tillPrinter.printed).toMatch(/\x1d!\x11\x1bE1\+99365111222/);
      expect(tillPrinter.printed).toMatch(/\x1d!\x11\x1bE1Oguzhan 12/);

      // A second pass over the same order prints no second slip.
      await autoPrint.flush(id);
      await settle();
      expect(tillPrinter.printedText.split('КУРЬЕР #').length - 1).toBe(1);
    });

    it('is not printed for an order that is not a delivery', async () => {
      await place({ orderType: 'TAKEAWAY' });
      await settle();
      expect(tillPrinter.printedText).not.toContain('КУРЬЕР');
    });
  });

  describe('the bill QR', () => {
    const bill = async (id: string) => {
      tillPrinter.reset();
      await auth(api().post(`/orders/${id}/bill`)).expect(201);
      return tillPrinter.printed;
    };

    it('is on the bill of a guest with no account', async () => {
      const id = await place({ orderType: 'DINE_IN', tableId: world.assignedTableId });
      expect(await bill(id)).toContain(`/claim/${id}`);
    });

    it('is left off when the order already belongs to an account', async () => {
      const id = await place({ orderType: 'DINE_IN', tableId: world.assignedTableId });
      const customer = await fixture.prisma.appCustomer.create({
        data: { phone: '+99365999999', name: 'Maral' },
      });
      await fixture.prisma.order.update({ where: { id }, data: { appCustomerId: customer.id } });
      expect(await bill(id)).not.toContain('/claim/');
    });
  });

  describe("a dish's composition for the till", () => {
    it('names what the dish is made of, with no quantities', async () => {
      const res = await auth(api().get(`/menu/dishes/${world.dishId}/composition`)).expect(200);
      expect(res.body.items).toEqual([{ nameEn: 'Milk', nameRu: 'Молоко', nameTm: null }]);
      expect(JSON.stringify(res.body)).not.toMatch(/qty|Qty|cost|price/);
    });

    it('answers 404 for a dish that is not this branch’s', async () => {
      await auth(
        api().get('/menu/dishes/00000000-0000-4000-8000-000000000000/composition'),
      ).expect(404);
    });
  });
});

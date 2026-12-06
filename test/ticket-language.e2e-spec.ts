import request from 'supertest';
import { AutoPrintService } from '../src/modules/kitchen/auto-print.service';
import { AppFixture } from './app-fixture';
import { FakePrinter } from './fake-printer';
import { TestWorld, buildWorld } from './seed-fixture';

/// Each printer prints in its own language: a bar staffed by one crew and a
/// kitchen by another should not be forced to share. The item names come off
/// the order rather than the menu — by the time paper comes out the dish may
/// have been renamed, or deleted.
describe('the language a printer prints in', () => {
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
    printer.reset();
    world = await buildWorld(fixture.prisma);
    token = fixture.tokenFor(world.cashierCtx);
    autoPrint = fixture.app.get(AutoPrintService);
    await fixture.prisma.kitchenStation.update({
      where: { id: world.stationId },
      data: { printerIp: '127.0.0.1', printerPort: printer.port },
    });
  });

  const api = () => request(fixture.app.getHttpServer());
  const auth = <T extends request.Test>(req: T): T =>
    req.set('Authorization', `Bearer ${token}`) as T;

  const setStationLang = (language: string) =>
    auth(api().patch(`/kitchen/stations/${world.stationId}`)).send({ language });

  async function openOrder(): Promise<string> {
    const res = await auth(api().post('/orders'))
      .send({
        orderType: 'DINE_IN',
        tableId: world.assignedTableId,
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
      })
      .expect(201);
    return res.body.id;
  }

  describe('choosing it', () => {
    it('defaults to English', async () => {
      const res = await auth(api().get('/kitchen/stations')).expect(200);
      expect(res.body.find((s: { id: string }) => s.id === world.stationId).language).toBe('en');
    });

    it('takes the three the menu is written in', async () => {
      for (const language of ['ru', 'tm', 'en']) {
        const res = await setStationLang(language).expect(200);
        expect(res.body.language).toBe(language);
      }
    });

    it('refuses one nothing is translated into', async () => {
      await setStationLang('fr').expect(400);
      await setStationLang('russian').expect(400);
    });

    it('is set per station, not per branch', async () => {
      const other = await fixture.prisma.kitchenStation.create({
        data: { branchId: world.branchId, name: 'Grill', language: 'tm' },
      });
      await setStationLang('ru').expect(200);

      const res = await auth(api().get('/kitchen/stations')).expect(200);
      const byId = new Map(res.body.map((s: { id: string }) => [s.id, s]));
      expect((byId.get(world.stationId) as { language: string }).language).toBe('ru');
      expect((byId.get(other.id) as { language: string }).language).toBe('tm');
    });

    it('is its own setting on the receipt printer', async () => {
      await auth(api().patch('/settings')).send({ receiptPrinterLanguage: 'ru' }).expect(200);

      const res = await auth(api().get('/settings')).expect(200);
      expect(res.body.receiptPrinterLanguage).toBe('ru');
      await auth(api().patch('/settings')).send({ receiptPrinterLanguage: 'fr' }).expect(400);
    });
  });

  describe('printing in it', () => {
    it('prints the ticket in the station\'s language', async () => {
      await setStationLang('ru').expect(200);
      const orderId = await openOrder();

      await autoPrint.flush(orderId);

      // A dine-in ticket names its table («Стол: …») in the station's language.
      expect(printer.printed).toContain('Стол:');
    });

    it('prints the dish under the name it has in that language', async () => {
      await fixture.prisma.dish.update({
        where: { id: world.dishId },
        data: { nameEn: 'Chocolate Cake', nameRu: 'Шоколадный торт' },
      });
      await setStationLang('ru').expect(200);
      const orderId = await openOrder();

      await autoPrint.flush(orderId);

      expect(printer.printed).toContain('Шоколадный торт');
      expect(printer.printed).not.toContain('Chocolate Cake');
    });

    it('keeps the name the dish had when it was ordered', async () => {
      await fixture.prisma.dish.update({
        where: { id: world.dishId },
        data: { nameRu: 'Шоколадный торт' },
      });
      await setStationLang('ru').expect(200);
      const orderId = await openOrder();

      // Renamed after the order was taken, before the ticket went out.
      await fixture.prisma.dish.update({
        where: { id: world.dishId },
        data: { nameRu: 'Медовик' },
      });
      await autoPrint.flush(orderId);

      expect(printer.printed).toContain('Шоколадный торт');
      expect(printer.printed).not.toContain('Медовик');
    });

    it('falls back to the base name where the menu has no translation', async () => {
      await fixture.prisma.dish.update({
        where: { id: world.dishId },
        data: { nameEn: 'Flat White', nameTm: null },
      });
      await setStationLang('tm').expect(200);
      const orderId = await openOrder();

      await autoPrint.flush(orderId);

      expect(printer.printed).toContain('Flat White');
    });
  });
});

import request from 'supertest';
import { AutoPrintService } from '../src/modules/kitchen/auto-print.service';
import { AppFixture } from './app-fixture';
import { FakePrinter, PRINTER_STATUS } from './fake-printer';
import { TestWorld, buildWorld } from './seed-fixture';

/// Одно блюдо — на несколько станций (card #176).
///
/// A burger is fried on the grill and its salad built in the cold kitchen, so
/// one line has to reach two printers. The dish keeps its main station — the
/// one that cooks it and says when it is ready — and names more stations that
/// get the whole line on paper as well.
describe('a dish printed at more than one station', () => {
  const fixture = new AppFixture();
  const barPrinter = new FakePrinter();
  const grillPrinter = new FakePrinter();
  let world: TestWorld;
  let token: string;
  let cookToken: string;
  let autoPrint: AutoPrintService;
  let barId: string;
  let grillId: string;

  beforeAll(async () => {
    await fixture.start();
    await barPrinter.start();
    await grillPrinter.start();
  });

  afterAll(async () => {
    await barPrinter.stop();
    await grillPrinter.stop();
    await fixture.stop();
  });

  beforeEach(async () => {
    await fixture.reset();
    barPrinter.reset();
    grillPrinter.reset();
    world = await buildWorld(fixture.prisma);
    token = fixture.tokenFor(world.cashierCtx);
    cookToken = fixture.tokenFor(world.kitchenCtx);
    autoPrint = fixture.app.get(AutoPrintService);

    barId = world.stationId;
    await fixture.prisma.kitchenStation.update({
      where: { id: barId },
      data: { name: 'Bar', printerIp: '127.0.0.1', printerPort: barPrinter.port },
    });
    grillId = (
      await fixture.prisma.kitchenStation.create({
        data: {
          branchId: world.branchId,
          name: 'Grill',
          printerIp: '127.0.0.1',
          printerPort: grillPrinter.port,
        },
      })
    ).id;
  });

  const api = () => request(fixture.app.getHttpServer());
  const patchDish = (body: Record<string, unknown>) =>
    api().patch(`/menu/dishes/${world.dishId}`).set('Authorization', `Bearer ${token}`).send(body);
  const dishFromList = async () => {
    const res = await api().get('/menu/dishes').set('Authorization', `Bearer ${token}`).expect(200);
    return res.body.find((d: { id: string }) => d.id === world.dishId);
  };

  /// Печать считается удачной, когда байты приняла система, а FakePrinter
  /// читает их из сокета чуть позже. Без паузы проверка «принтер получил»
  /// иногда успевала раньше него и падала на загруженной машине.
  async function flush(orderId: string): Promise<void> {
    await autoPrint.flush(orderId);
    await new Promise((r) => setTimeout(r, 50));
  }

  async function orderAndPrint(): Promise<{ id: string; itemId: string }> {
    const res = await api()
      .post('/orders')
      .set('Authorization', `Bearer ${token}`)
      .send({
        orderType: 'DINE_IN',
        tableId: world.assignedTableId,
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1, note: 'no onion' }],
      })
      .expect(201);
    await flush(res.body.id);
    return { id: res.body.id, itemId: res.body.items[0].id };
  }

  const reload = (id: string) =>
    fixture.prisma.order.findUniqueOrThrow({ where: { id }, include: { items: true } });

  describe('in the menu', () => {
    it('keeps the extra stations and hands them back', async () => {
      const res = await patchDish({ extraStationIds: [grillId] }).expect(200);
      expect(res.body.kitchenStationId).toBe(barId);
      expect(res.body.extraStationIds).toEqual([grillId]);
      expect((await dishFromList()).extraStationIds).toEqual([grillId]);

      const link = await fixture.prisma.dishKitchenStation.findFirstOrThrow({
        where: { dishId: world.dishId },
      });
      expect(link).toMatchObject({ kitchenStationId: grillId, branchId: world.branchId });
    });

    it('answers an empty list for a dish with none, so a till knows the box takes the field', async () => {
      expect((await dishFromList()).extraStationIds).toEqual([]);
    });

    it('never lists the main station as an extra one', async () => {
      const res = await patchDish({ extraStationIds: [barId, grillId] }).expect(200);
      expect(res.body.extraStationIds).toEqual([grillId]);
    });

    it("refuses another branch's station", async () => {
      const elsewhere = await fixture.prisma.branch.create({
        data: { tenantId: world.tenantId, name: 'Elsewhere', address: 'x' },
      });
      const other = await fixture.prisma.kitchenStation.create({
        data: { branchId: elsewhere.id, name: 'Elsewhere' },
      });
      await patchDish({ extraStationIds: [other.id] }).expect(400);
    });

    it('takes them on a new dish too', async () => {
      const res = await api()
        .post('/menu/dishes')
        .set('Authorization', `Bearer ${token}`)
        .send({
          nameEn: 'Burger',
          price: 40,
          categoryIds: [world.categoryId],
          kitchenStationId: grillId,
          extraStationIds: [barId],
        })
        .expect(201);
      expect(res.body.extraStationIds).toEqual([barId]);
    });

    it('an older till that sends no list leaves it as it was', async () => {
      await patchDish({ extraStationIds: [grillId] }).expect(200);
      const res = await patchDish({ nameEn: 'Latte grande' }).expect(200);
      expect(res.body.extraStationIds).toEqual([grillId]);
    });

    it('moving the dish onto its extra station takes that station off the list', async () => {
      await patchDish({ extraStationIds: [grillId] }).expect(200);
      const res = await patchDish({ kitchenStationId: grillId }).expect(200);
      expect(res.body.extraStationIds).toEqual([]);
    });

    it('an empty list takes every extra station away', async () => {
      await patchDish({ extraStationIds: [grillId] }).expect(200);
      const res = await patchDish({ extraStationIds: [] }).expect(200);
      expect(res.body.extraStationIds).toEqual([]);
    });
  });

  describe('on paper', () => {
    it('prints the whole line at the main station and at each extra one', async () => {
      await patchDish({ extraStationIds: [grillId] }).expect(200);
      const { id } = await orderAndPrint();

      expect(barPrinter.printedText).toContain('Latte');
      expect(barPrinter.printedText).toContain('no onion');
      expect(grillPrinter.printedText).toContain('Latte');
      expect(grillPrinter.printedText).toContain('no onion');
      // No station name on the ticket: the printer stands at its station.
      expect(grillPrinter.printedText).not.toContain('GRILL');

      const order = await reload(id);
      expect(order.items[0].printedAt).not.toBeNull();
      // The line stays the main station's.
      expect(order.items[0].kitchenStationId).toBe(barId);
    });

    // Lounge Bar, 5 Dec: one of a dish's stations was down, and every retry
    // sent the ticket again to all of them — three copies on each printer.
    it('a retry goes only to the station that has not printed yet', async () => {
      await patchDish({ extraStationIds: [grillId] }).expect(200);
      grillPrinter.status = PRINTER_STATUS.outOfPaper;
      const { id } = await orderAndPrint();

      expect(barPrinter.received).toHaveLength(1);
      expect(grillPrinter.received).toHaveLength(0);
      expect((await reload(id)).items[0].printedAt).toBeNull();

      // The retries while the grill is still empty: the bar is not asked again.
      await flush(id);
      await flush(id);
      expect(barPrinter.received).toHaveLength(1);
      expect(grillPrinter.received).toHaveLength(0);

      // Paper back in: the grill gets its one ticket and the line is printed.
      grillPrinter.status = PRINTER_STATUS.ready;
      await flush(id);
      expect(barPrinter.received).toHaveLength(1);
      expect(grillPrinter.printedText).toContain('Latte');
      expect((await reload(id)).items[0].printedAt).not.toBeNull();
    });

    it('two passes over one order at once print it once', async () => {
      await patchDish({ extraStationIds: [grillId] }).expect(200);
      const res = await api()
        .post('/orders')
        .set('Authorization', `Bearer ${token}`)
        .send({
          orderType: 'DINE_IN',
          tableId: world.assignedTableId,
          items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
        })
        .expect(201);
      await Promise.all([autoPrint.flush(res.body.id), autoPrint.flush(res.body.id)]);
      expect(barPrinter.received).toHaveLength(1);
      expect(grillPrinter.received).toHaveLength(1);
    });

    it('a dish with no extra stations prints only where it always did', async () => {
      await orderAndPrint();
      expect(barPrinter.printedText).toContain('Latte');
      expect(grillPrinter.received).toHaveLength(0);
    });

    it('skips an extra station that is switched off', async () => {
      await patchDish({ extraStationIds: [grillId] }).expect(200);
      await fixture.prisma.kitchenStation.update({ where: { id: grillId }, data: { isActive: false } });
      const { id } = await orderAndPrint();

      expect(barPrinter.printedText).toContain('Latte');
      expect(grillPrinter.received).toHaveLength(0);
      expect((await reload(id)).items[0].printedAt).not.toBeNull();
    });

    it('tells the extra station when the line is taken off', async () => {
      await patchDish({ extraStationIds: [grillId] }).expect(200);
      const { id, itemId } = await orderAndPrint();
      barPrinter.reset();
      grillPrinter.reset();

      await api()
        .post(`/orders/${id}/items/${itemId}/cancel-request`)
        .set('Authorization', `Bearer ${fixture.tokenFor(world.waiterCtx)}`)
        .send({ reason: 'QUALITY' })
        .expect(201);

      expect(barPrinter.received.length).toBeGreaterThan(0);
      expect(grillPrinter.received.length).toBeGreaterThan(0);
      expect(grillPrinter.printedText).toContain('Latte');
    });
  });

  describe('deleting a station', () => {
    it("takes it off every dish's list, and the dish still prints at its own", async () => {
      await patchDish({ extraStationIds: [grillId] }).expect(200);
      await api()
        .delete(`/kitchen/stations/${grillId}`)
        .set('Authorization', `Bearer ${token}`)
        .expect(200);

      expect(await fixture.prisma.dishKitchenStation.count()).toBe(0);
      expect((await dishFromList()).extraStationIds).toEqual([]);

      await orderAndPrint();
      expect(barPrinter.printedText).toContain('Latte');
    });

    it('a link left pointing at a station that is gone is skipped', async () => {
      // As sync could leave it: the link arrived, the station never did.
      await fixture.prisma.dishKitchenStation.create({
        data: {
          dishId: world.dishId,
          kitchenStationId: '00000000-0000-4000-8000-000000000176',
          branchId: world.branchId,
        },
      });
      const { id } = await orderAndPrint();
      expect(barPrinter.printedText).toContain('Latte');
      expect((await reload(id)).items[0].printedAt).not.toBeNull();
    });
  });

  describe('on the kitchen screen', () => {
    const queue = (query: string) =>
      api().get(`/kitchen/queue?${query}`).set('Authorization', `Bearer ${cookToken}`).expect(200);

    it("an older screen never sees a line it would mark ready for somebody else", async () => {
      await patchDish({ extraStationIds: [grillId] }).expect(200);
      await orderAndPrint();

      expect((await queue(`stationId=${grillId}`)).body).toHaveLength(0);
      const all = (await queue('')).body;
      expect(all).toHaveLength(1);
      expect(all[0].items).toHaveLength(1);
      expect(all[0].items[0]).toMatchObject({ stationId: barId, viewOnly: false });
    });

    it('a screen that asks for them gets them, for reading only', async () => {
      await patchDish({ extraStationIds: [grillId] }).expect(200);
      await orderAndPrint();

      const grill = (await queue(`stationId=${grillId}&includeShared=true`)).body;
      expect(grill).toHaveLength(1);
      expect(grill[0].items[0]).toMatchObject({ stationId: grillId, viewOnly: true });

      const bar = (await queue(`stationId=${barId}&includeShared=true`)).body;
      expect(bar[0].items[0]).toMatchObject({ stationId: barId, viewOnly: false });
    });
  });
});

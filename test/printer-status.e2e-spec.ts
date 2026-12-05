import request from 'supertest';
import { AutoPrintService } from '../src/modules/kitchen/auto-print.service';
import { AppFixture } from './app-fixture';
import { FakePrinter, PRINTER_STATUS } from './fake-printer';
import { TestWorld, buildWorld } from './seed-fixture';

/// A printer with no paper still accepts a ticket and says nothing, so
/// "we sent it" was never the same as "it came out". These cover asking the
/// printer first — both for the console's test button and for the auto-print
/// run that decides whether an order counts as sent to the kitchen.
describe('printer status', () => {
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
  });

  const wireStation = () =>
    fixture.prisma.kitchenStation.update({
      where: { id: world.stationId },
      data: { printerIp: '127.0.0.1', printerPort: printer.port },
    });

  const testStation = () =>
    request(fixture.app.getHttpServer())
      .post(`/kitchen/stations/${world.stationId}/test`)
      .set('Authorization', `Bearer ${token}`);

  async function openOrder(): Promise<string> {
    const res = await request(fixture.app.getHttpServer())
      .post('/orders')
      .set('Authorization', `Bearer ${token}`)
      .send({
        orderType: 'DINE_IN',
        tableId: world.assignedTableId,
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
      })
      .expect(201);
    return res.body.id;
  }

  const reload = (id: string) =>
    fixture.prisma.order.findUniqueOrThrow({ where: { id }, include: { items: true } });

  describe('the test button', () => {
    it('prints nothing when the till only asks how the printer is', async () => {
      await wireStation();

      const res = await testStation().expect(201);

      expect(res.body.printed).toBeUndefined();
      expect(printer.received).toHaveLength(0);
    });

    it('prints a test page ruled for the paper the station is set to', async () => {
      await wireStation();
      await fixture.prisma.kitchenStation.update({
        where: { id: world.stationId },
        data: { paperWidth: 58 },
      });

      const res = await testStation().send({ print: true }).expect(201);

      expect(res.body).toMatchObject({ reachable: true, fault: null, printed: true });
      // The write is acknowledged on the box's side of the socket; the fake
      // printer reads it a moment later.
      for (let i = 0; i < 50 && printer.received.length === 0; i++) {
        await new Promise((r) => setTimeout(r, 20));
      }
      const lines = printer.printedText.split('\n');
      expect(lines).toContain('12345678901234567890123456789012');
      expect(lines.some((l) => /^\d{33,}/.test(l))).toBe(false);
    });

    it('prints the test page in Zywell code pages for a Zywell station', async () => {
      await wireStation();
      await fixture.prisma.kitchenStation.update({
        where: { id: world.stationId },
        data: { printerModel: 'zywell' },
      });

      const res = await testStation().send({ print: true }).expect(201);

      expect(res.body).toMatchObject({ printed: true });
      for (let i = 0; i < 50 && printer.received.length === 0; i++) {
        await new Promise((r) => setTimeout(r, 20));
      }
      const bytes = Buffer.concat(printer.received);
      // ESC t 17 / 18 are Xprinter's pages; a Zywell gets its own: 37 (PC866)
      // after every reset, 2 for Turkmen.
      for (let i = 0; i < bytes.length - 2; i++) {
        if (bytes[i] === 0x1b && bytes[i + 1] === 0x74) expect([2, 37]).toContain(bytes[i + 2]);
      }
      expect(bytes.includes(Buffer.from([0x1b, 0x74, 2]))).toBe(true);
      expect(bytes.includes(Buffer.from([0x1b, 0x74, 37]))).toBe(true);
    });

    it('reports a printer that is ready to print', async () => {
      await wireStation();

      const res = await testStation().expect(201);

      expect(res.body).toMatchObject({
        reachable: true,
        statusKnown: true,
        online: true,
        coverOpen: false,
        paperOut: false,
        fault: null,
      });
    });

    it('reports an empty roll', async () => {
      await wireStation();
      printer.status = PRINTER_STATUS.outOfPaper;

      const res = await testStation().expect(201);

      expect(res.body.paperOut).toBe(true);
      expect(res.body.fault).toBe('out of paper');
    });

    it('reports a lifted lid as the lid, not as missing paper', async () => {
      await wireStation();
      printer.status = PRINTER_STATUS.coverOpen;

      const res = await testStation().expect(201);

      expect(res.body.coverOpen).toBe(true);
      expect(res.body.fault).toBe('cover open');
    });

    it('reports a printer nothing answers at', async () => {
      await fixture.prisma.kitchenStation.update({
        where: { id: world.stationId },
        // Nothing listens here; the socket refuses immediately.
        data: { printerIp: '127.0.0.1', printerPort: 9 },
      });

      const res = await testStation().expect(201);

      expect(res.body.reachable).toBe(false);
      expect(res.body.fault).not.toBeNull();
    });

    it('says a station with no address has nothing to ask', async () => {
      await testStation().expect(400);
    });
  });

  describe('printing an order', () => {
    it('sends the ticket and moves the order when the printer is ready', async () => {
      await wireStation();
      const orderId = await openOrder();

      await autoPrint.flush(orderId);

      expect((await reload(orderId)).orderStatus).toBe('SENT_TO_KITCHEN');
      expect(printer.printed).toContain('Latte');
    });

    it('holds the ticket back when the roll is empty, not the order', async () => {
      await wireStation();
      printer.status = PRINTER_STATUS.outOfPaper;
      const orderId = await openOrder();

      await autoPrint.flush(orderId);

      // Nothing came out, and nothing claims it did. The kitchen is still
      // told: its screens read what has been sent, and an empty roll is no
      // reason for the food to go unmade.
      const order = await reload(orderId);
      expect(order.items[0].printedAt).toBeNull();
      expect(printer.printed).toBe('');
      expect(order.orderStatus).toBe('SENT_TO_KITCHEN');
    });

    it('prints once the paper is back, with no second order needed', async () => {
      await wireStation();
      printer.status = PRINTER_STATUS.outOfPaper;
      const orderId = await openOrder();
      await autoPrint.flush(orderId);

      printer.status = PRINTER_STATUS.ready;
      await autoPrint.flush(orderId);

      expect((await reload(orderId)).orderStatus).toBe('SENT_TO_KITCHEN');
      expect(printer.printed).toContain('Latte');
    });

    it('prints on a low roll rather than stopping service over it', async () => {
      await wireStation();
      printer.status = PRINTER_STATUS.paperLow;
      const orderId = await openOrder();

      await autoPrint.flush(orderId);

      expect((await reload(orderId)).orderStatus).toBe('SENT_TO_KITCHEN');
    });

    it('still prints at a printer that answers no status query', async () => {
      // Not every printer supports the status commands. One that stays silent
      // must not stop the kitchen — write-and-hope is what we had before.
      await wireStation();
      printer.mute = true;
      const orderId = await openOrder();

      await autoPrint.flush(orderId);

      expect((await reload(orderId)).orderStatus).toBe('SENT_TO_KITCHEN');
      expect(printer.printed).toContain('Latte');
    });
  });
});

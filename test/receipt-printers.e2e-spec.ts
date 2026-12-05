import request from 'supertest';
import { AutoPrintService } from '../src/modules/kitchen/auto-print.service';
import { AppFixture } from './app-fixture';
import { FakePrinter } from './fake-printer';
import { TestWorld, buildWorld } from './seed-fixture';

/// Свой принтер у каждой кассы и принтер для курьеров (5 декабря).
///
/// В кафе три кассы, у каждой свой принтер рядом. Счёт выходит у той кассы,
/// которая его попросила; касса без выбора — у принтера филиала, как раньше.
describe('receipt printers, one per till', () => {
  const fixture = new AppFixture();
  const branchPrinter = new FakePrinter();
  const tillTwo = new FakePrinter();
  const courierDesk = new FakePrinter();
  let world: TestWorld;
  let token: string;
  let autoPrint: AutoPrintService;

  beforeAll(async () => {
    await fixture.start();
    await branchPrinter.start();
    await tillTwo.start();
    await courierDesk.start();
  });

  afterAll(async () => {
    await branchPrinter.stop();
    await tillTwo.stop();
    await courierDesk.stop();
    await fixture.stop();
  });

  beforeEach(async () => {
    await fixture.reset();
    branchPrinter.reset();
    tillTwo.reset();
    courierDesk.reset();
    world = await buildWorld(fixture.prisma);
    token = fixture.tokenFor(world.cashierCtx);
    autoPrint = fixture.app.get(AutoPrintService);
    await fixture.prisma.branch.update({
      where: { id: world.branchId },
      data: { receiptPrinterIp: '127.0.0.1', receiptPrinterPort: branchPrinter.port },
    });
  });

  const api = () => request(fixture.app.getHttpServer());
  const auth = (r: request.Test) => r.set('Authorization', `Bearer ${token}`);

  const addPrinter = (body: Record<string, unknown>) =>
    auth(api().post('/settings/receipt-printers'))
      .send({ printerIp: '127.0.0.1', ...body })
      .expect(201)
      .then((r) => r.body as { id: string; isCourier: boolean });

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

  it('prints the bill on the printer the till named', async () => {
    const two = await addPrinter({ name: 'Касса 2', printerPort: tillTwo.port });
    const id = await openOrder();

    await auth(api().post(`/orders/${id}/bill`)).send({ printerId: two.id }).expect(201);

    // A new printer prints in Russian unless told otherwise.
    expect(tillTwo.printedText).toContain('Латте');
    expect(branchPrinter.printedText).toBe('');
  });

  it('prints on the branch printer for a till that names none', async () => {
    await addPrinter({ name: 'Касса 2', printerPort: tillTwo.port });
    const id = await openOrder();

    await auth(api().post(`/orders/${id}/bill`)).send({}).expect(201);

    expect(branchPrinter.printedText).toContain('Latte');
    expect(tillTwo.printedText).toBe('');
  });

  it('falls back to the branch printer when the named one is switched off', async () => {
    const two = await addPrinter({ name: 'Касса 2', printerPort: tillTwo.port, isActive: false });
    const id = await openOrder();

    await auth(api().post(`/orders/${id}/bill`)).send({ printerId: two.id }).expect(201);

    expect(branchPrinter.printedText).toContain('Latte');
    expect(tillTwo.printedText).toBe('');
  });

  it('prints in the language and on the paper of the chosen printer', async () => {
    const two = await addPrinter({
      name: 'Касса 2',
      printerPort: tillTwo.port,
      language: 'ru',
      paperWidth: 58,
    });
    const id = await openOrder();

    await auth(api().post(`/orders/${id}/bill`)).send({ printerId: two.id }).expect(201);

    expect(tillTwo.printedText).toContain('ИТОГО');
    for (const line of tillTwo.printedText.split('\n')) {
      if (/[┌├└│]/.test(line)) expect(line.length).toBeLessThanOrEqual(32);
    }
  });

  it('keeps one courier printer: marking another unmarks the first', async () => {
    const a = await addPrinter({ name: 'Касса 1', printerPort: tillTwo.port, isCourier: true });
    const b = await addPrinter({ name: 'Курьеры', printerPort: courierDesk.port, isCourier: true });

    const list = await auth(api().get('/settings/receipt-printers')).expect(200);
    const courier = list.body.filter((p: { isCourier: boolean }) => p.isCourier);
    expect(courier.map((p: { id: string }) => p.id)).toEqual([b.id]);
    expect(list.body.find((p: { id: string }) => p.id === a.id).isCourier).toBe(false);
  });

  it('prints the courier slip on the courier printer', async () => {
    await addPrinter({ name: 'Курьеры', printerPort: courierDesk.port, isCourier: true });
    const res = await auth(api().post('/orders'))
      .send({
        orderType: 'DELIVERY',
        customerPhone: '+99365111222',
        deliveryAddress: 'Oguzhan 12',
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
      })
      .expect(201);
    await autoPrint.flush(res.body.id);
    await new Promise((resolve) => setTimeout(resolve, 300));

    expect(courierDesk.printedText).toContain('+99365111222');
    expect(branchPrinter.printedText).not.toContain('+99365111222');
  });

  it('removes a printer from the list, and a till still naming it prints on the default', async () => {
    const two = await addPrinter({ name: 'Касса 2', printerPort: tillTwo.port });
    await auth(api().delete(`/settings/receipt-printers/${two.id}`)).expect(200);

    const list = await auth(api().get('/settings/receipt-printers')).expect(200);
    expect(list.body).toEqual([]);

    const id = await openOrder();
    await auth(api().post(`/orders/${id}/bill`)).send({ printerId: two.id }).expect(201);
    expect(branchPrinter.printedText).toContain('Latte');
  });

  it('tests one printer by its id', async () => {
    const two = await addPrinter({ name: 'Касса 2', printerPort: tillTwo.port });
    const res = await auth(api().post(`/settings/receipt-printers/${two.id}/test`))
      .send({ print: true })
      .expect(201);
    expect(res.body.printed).toBe(true);
    // The write is acknowledged on the box's side; the fake reads it a moment later.
    for (let i = 0; i < 50 && tillTwo.received.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(tillTwo.printedText.toUpperCase()).toContain('КАССА 2');
  });
});

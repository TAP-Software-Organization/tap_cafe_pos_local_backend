import request from 'supertest';
import { AutoPrintService } from '../src/modules/kitchen/auto-print.service';
import { AppFixture } from './app-fixture';
import { FakePrinter, PRINTER_STATUS } from './fake-printer';
import { TestWorld, buildWorld } from './seed-fixture';

/// A combo has no station of its own — it is a bundle of dishes that may be
/// made in different places. A business lunch is a pizza from one station, a
/// dessert and a drink from another, and each has to be told only about its
/// own part: printing the whole combo everywhere has two stations making the
/// same thing.
describe('routing a combo across stations', () => {
  const fixture = new AppFixture();
  const barPrinter = new FakePrinter();
  const grillPrinter = new FakePrinter();
  let world: TestWorld;
  let token: string;
  let autoPrint: AutoPrintService;

  let barStationId: string;
  let grillStationId: string;
  let comboId: string;
  let drinkSlotId: string;
  let mainSlotId: string;
  let drinkDishId: string;
  let mainDishId: string;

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
    autoPrint = fixture.app.get(AutoPrintService);

    // The fixture's own station becomes the bar; the grill is new.
    barStationId = world.stationId;
    await fixture.prisma.kitchenStation.update({
      where: { id: barStationId },
      data: { name: 'Bar', printerIp: '127.0.0.1', printerPort: barPrinter.port },
    });
    grillStationId = (
      await fixture.prisma.kitchenStation.create({
        data: {
          branchId: world.branchId,
          name: 'Grill',
          printerIp: '127.0.0.1',
          printerPort: grillPrinter.port,
        },
      })
    ).id;

    drinkDishId = world.dishId; // already on the fixture's station
    mainDishId = (
      await fixture.prisma.dish.create({
        data: {
          branchId: world.branchId,
          nameEn: 'Steak',
          price: 50,
          kitchenStationId: grillStationId,
        },
      })
    ).id;

    const combo = await fixture.prisma.combo.create({
      data: { branchId: world.branchId, nameEn: 'Business Lunch', basePrice: 60 },
    });
    comboId = combo.id;
    drinkSlotId = (
      await fixture.prisma.comboSlot.create({
        data: { comboId: combo.id, nameEn: 'Drink', quantity: 1 },
      })
    ).id;
    mainSlotId = (
      await fixture.prisma.comboSlot.create({
        data: { comboId: combo.id, nameEn: 'Main', quantity: 1 },
      })
    ).id;
    await fixture.prisma.comboSlotOption.createMany({
      data: [
        { comboSlotId: drinkSlotId, dishId: drinkDishId, isDefault: true },
        { comboSlotId: mainSlotId, dishId: mainDishId, isDefault: true },
      ],
    });
  });

  async function orderTheCombo(): Promise<string> {
    const res = await request(fixture.app.getHttpServer())
      .post('/orders')
      .set('Authorization', `Bearer ${token}`)
      .send({
        orderType: 'DINE_IN',
        tableId: world.assignedTableId,
        items: [
          {
            itemType: 'COMBO',
            comboId,
            quantity: 1,
            comboSlotSelections: [
              { comboSlotId: drinkSlotId, picks: [{ dishId: drinkDishId }] },
              { comboSlotId: mainSlotId, picks: [{ dishId: mainDishId }] },
            ],
          },
        ],
      })
      .expect(201);
    return res.body.id;
  }

  const reload = (id: string) =>
    fixture.prisma.order.findUniqueOrThrow({ where: { id }, include: { items: true } });

  it('gives each station only the dish it makes', async () => {
    const orderId = await orderTheCombo();

    await autoPrint.flush(orderId);

    // A cook makes the steak, not the business lunch, so the dish is the row.
    // The ticket is a ruled table now, so the quantity and the name sit in
    // their own cells rather than side by side in one string.
    expect(grillPrinter.printedText).toMatch(/1x\s*│\s*Steak/);
    expect(grillPrinter.printed).not.toContain('Drink');

    expect(barPrinter.printed).not.toContain('Steak');
  });

  it('names the combo under the dish, so neither sheet reads as a loose one', async () => {
    const orderId = await orderTheCombo();

    await autoPrint.flush(orderId);

    // Small, under the name: enough to know it plates with something another
    // station is making.
    expect(grillPrinter.printed).toContain('(Business Lunch - Main)');
    expect(barPrinter.printed).toContain('(Business Lunch - Drink)');
  });

  it('counts the combo printed only once every station has had its sheet', async () => {
    // The bar can print while the grill is out of paper. Half a combo is not
    // a combo that has been printed: the line stays unprinted and the whole
    // thing is retried. The order itself is the kitchen's either way — the
    // screens must show the food whatever the paper is doing.
    grillPrinter.status = PRINTER_STATUS.outOfPaper;
    const orderId = await orderTheCombo();

    await autoPrint.flush(orderId);

    const order = await reload(orderId);
    expect(order.items[0].printedAt).toBeNull();
    expect(barPrinter.printed).toContain('Business Lunch');
    expect(order.orderStatus).toBe('SENT_TO_KITCHEN');
  });

  it('finishes the combo once the stopped station is back', async () => {
    grillPrinter.status = PRINTER_STATUS.outOfPaper;
    const orderId = await orderTheCombo();
    await autoPrint.flush(orderId);

    grillPrinter.status = PRINTER_STATUS.ready;
    await autoPrint.flush(orderId);

    expect((await reload(orderId)).orderStatus).toBe('SENT_TO_KITCHEN');
    expect(grillPrinter.printedText).toMatch(/1x\s*│\s*Steak/);
  });

  it('sends a single-station combo to that station alone', async () => {
    // Both slots from the bar: the grill has nothing to do and gets nothing.
    await fixture.prisma.dish.update({
      where: { id: mainDishId },
      data: { kitchenStationId: barStationId },
    });
    const orderId = await orderTheCombo();

    await autoPrint.flush(orderId);

    expect(barPrinter.printed).toContain('(Business Lunch - Drink)');
    expect(barPrinter.printed).toContain('(Business Lunch - Main)');
    expect(grillPrinter.printed).toBe('');
    expect((await reload(orderId)).orderStatus).toBe('SENT_TO_KITCHEN');
  });

  it('carries an extra chosen inside the combo to the station making it', async () => {
    // "No sugar" on the drink inside a business lunch matters to the bar
    // exactly as much as it would on a loose one — and never reached paper.
    const extra = await fixture.prisma.extra.create({
      data: { branchId: world.branchId, nameEn: 'No sugar', priceDelta: 0 },
    });
    await fixture.prisma.dishExtra.create({
      data: { dishId: drinkDishId, extraId: extra.id },
    });

    const res = await request(fixture.app.getHttpServer())
      .post('/orders')
      .set('Authorization', `Bearer ${token}`)
      .send({
        orderType: 'DINE_IN',
        tableId: world.assignedTableId,
        items: [
          {
            itemType: 'COMBO',
            comboId,
            quantity: 1,
            comboSlotSelections: [
              {
                comboSlotId: drinkSlotId,
                picks: [{ dishId: drinkDishId, extraIds: [extra.id] }],
              },
              { comboSlotId: mainSlotId, picks: [{ dishId: mainDishId }] },
            ],
          },
        ],
      })
      .expect(201);

    await autoPrint.flush(res.body.id);

    expect(barPrinter.printed).toContain('+ No sugar');
    // It belongs to the drink, so the grill has no business with it.
    expect(grillPrinter.printed).not.toContain('No sugar');
  });

  it('keeps a slot whose dish is gone on the sheet of the busiest station', async () => {
    // The dish behind an option can be deleted; the slot must not vanish off
    // every sheet with it.
    const orderId = await orderTheCombo();
    await fixture.prisma.orderItemComboSlotOption.updateMany({
      where: { dishId: mainDishId },
      data: { dishId: null },
    });

    await autoPrint.flush(orderId);

    expect(barPrinter.printed).toContain('(Business Lunch - Drink)');
    expect(barPrinter.printed).toContain('(Business Lunch - Main)');
    expect((await reload(orderId)).orderStatus).toBe('SENT_TO_KITCHEN');
  });
});

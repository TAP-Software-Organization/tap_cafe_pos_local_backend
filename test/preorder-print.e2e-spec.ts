import request from 'supertest';
import { AppFixture } from './app-fixture';
import { FakePrinter } from './fake-printer';
import { TestWorld, buildWorld } from './seed-fixture';
import { AutoPrintService } from '../src/modules/kitchen/auto-print.service';
import { PreordersService } from '../src/modules/reservations/preorders.service';

/// Rasul, 6 Dec 2026: a booking's preorder printed in the kitchen as soon as
/// the till accepted the booking, and in English. It is to print when the
/// guests sit down, once, in the language the printer is set to.
describe('a preorder on the kitchen printer', () => {
  const fixture = new AppFixture();
  const printer = new FakePrinter();
  let world: TestWorld;
  let token: string;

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
    await fixture.prisma.kitchenStation.update({
      where: { id: world.stationId },
      data: { printerIp: '127.0.0.1', printerPort: printer.port, language: 'ru' },
    });
    // The dish as the menu has it now; the preorder line below carries only
    // the English name, the way the remote wrote it before 6 Dec.
    await fixture.prisma.dish.update({ where: { id: world.dishId }, data: { nameRu: 'Латте по-русски' } });
  });

  const api = () => request(fixture.app.getHttpServer());
  const settle = () => new Promise((r) => setTimeout(r, 300));

  async function preorder() {
    const order = await fixture.prisma.order.create({
      data: {
        tenantId: world.tenantId,
        branchId: world.branchId,
        orderNumber: 77,
        orderType: 'DINE_IN',
        orderStatus: 'PENDING',
        subtotal: 20,
        total: 20,
        note: 'Preorder for a reservation',
        items: {
          create: {
            itemType: 'DISH',
            dishId: world.dishId,
            kitchenStationId: world.stationId,
            nameSnapshot: 'Latte',
            priceSnapshot: 10,
            unitPrice: 10,
            totalPrice: 20,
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
        // Ten minutes away: inside the old quarter-hour lead.
        reservedFor: new Date(Date.now() + 10 * 60_000),
        status: 'PENDING',
        createdBy: null,
        tableId: world.assignedTableId,
        orderId: order.id,
      },
    });
    return { order, booking };
  }

  it('prints nothing when the booking is accepted, once at seating, in Russian', async () => {
    const { booking } = await preorder();

    await api().post(`/reservations/${booking.id}/confirm`).set('Authorization', `Bearer ${token}`).expect(201);
    await fixture.app.get(PreordersService).sweep();
    await (fixture.app.get(AutoPrintService) as unknown as { sweep(): Promise<void> }).sweep();
    await settle();
    expect(printer.received).toHaveLength(0);

    await api().post(`/reservations/${booking.id}/seat`).set('Authorization', `Bearer ${token}`).expect(201);
    await settle();
    expect(printer.printed).toContain('Латте по-русски');
    expect(printer.printed).not.toContain('Latte');
    const tickets = printer.received.length;
    expect(tickets).toBeGreaterThan(0);

    // Heard again — by sync, by both backstops — and nothing more comes out.
    const seated = await fixture.prisma.reservation.findUniqueOrThrow({ where: { id: booking.id } });
    await fixture.app.get(PreordersService).seatedElsewhere(seated);
    await fixture.app.get(PreordersService).sweep();
    await (fixture.app.get(AutoPrintService) as unknown as { sweep(): Promise<void> }).sweep();
    await settle();
    expect(printer.received).toHaveLength(tickets);
  });
});

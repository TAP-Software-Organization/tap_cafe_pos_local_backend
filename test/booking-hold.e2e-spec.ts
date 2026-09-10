import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// A table with a booking coming up stops taking walk-ins — but only close to
/// the hour, and never absolutely: the waiter is in the room and can see
/// whether these guests will be gone in time.
describe('a table held for a booking', () => {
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

  const bookTable = (hoursFromNow: number) =>
    fixture.prisma.reservation.create({
      data: {
        branchId: world.branchId,
        tableId: world.assignedTableId,
        customerNameSnapshot: 'Maral',
        customerPhoneSnapshot: '+99365111111',
        guestsCount: 2,
        reservedFor: new Date(Date.now() + hoursFromNow * 3600_000),
        durationMinutes: 90,
        status: 'CONFIRMED',
        createdBy: null,
      },
    });

  const seat = (body: Record<string, unknown> = {}) =>
    request(server())
      .post('/orders')
      .set('Authorization', `Bearer ${token}`)
      .send({
        orderType: 'DINE_IN',
        tableId: world.assignedTableId,
        items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
        ...body,
      });

  it('takes walk-ins while the booking is still hours away', async () => {
    // Lunch should not be refused for a table booked for dinner.
    await bookTable(5);

    await seat().expect(201);
  });

  it('holds the table once the booking is close', async () => {
    await bookTable(1);

    const res = await seat().expect(409);

    // The refusal names who and when, or the waiter cannot explain it to the
    // guests standing there — and it says so in fields, so the phone writes
    // the sentence in its own language rather than showing English prose.
    expect(res.body.error).toBe('TABLE_HELD_FOR_BOOKING');
    expect(res.body.hold.customerName).toBe('Maral');
    expect(res.body.hold.tableName).toBeTruthy();
    expect(Date.parse(res.body.hold.reservedFor)).toBeGreaterThan(Date.now());
  });

  it('seats them anyway when the waiter says so', async () => {
    await bookTable(1);

    const res = await seat({ overrideBookingHold: true }).expect(201);

    expect(res.body.tableId).toBe(world.assignedTableId);
  });

  it('lets a party in after the booking has run its course', async () => {
    // Booked for two hours ago, ninety minutes long: that window is over.
    await bookTable(-2.5);

    await seat().expect(201);
  });

  it('holds nothing for a booking that was called off', async () => {
    const booking = await bookTable(1);
    await fixture.prisma.reservation.update({
      where: { id: booking.id },
      data: { status: 'CANCELLED' },
    });

    await seat().expect(201);
  });

  it('holds the table against a move, too', async () => {
    // A party moving across the room is a party being seated.
    const other = await fixture.prisma.diningTable.findFirstOrThrow({
      where: { hall: { branchId: world.branchId }, id: { not: world.assignedTableId } },
    });
    const opened = await seat({ tableId: other.id }).expect(201);
    await bookTable(1);

    const refused = await request(server())
      .patch(`/orders/${opened.body.id}/table`)
      .set('Authorization', `Bearer ${token}`)
      .send({ tableId: world.assignedTableId })
      .expect(409);
    expect(refused.body.hold.customerName).toBe('Maral');

    await request(server())
      .patch(`/orders/${opened.body.id}/table`)
      .set('Authorization', `Bearer ${token}`)
      .send({ tableId: world.assignedTableId, overrideBookingHold: true })
      .expect(200);
  });
});

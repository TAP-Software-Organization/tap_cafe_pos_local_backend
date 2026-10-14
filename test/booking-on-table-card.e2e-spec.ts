import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// A booking a guest made is of no use to the floor if nobody standing in the
/// room can see it. The floor plan is what the cashier's and the waiter's
/// table cards are drawn from, and it used to answer only "FREE" for a table
/// that was spoken for — the booking lived in its own table and never reached
/// the card.
describe('a booking on the table card', () => {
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

  const book = (
    hoursFromNow: number,
    extra: Record<string, unknown> = {},
  ) =>
    fixture.prisma.reservation.create({
      data: {
        branchId: world.branchId,
        tableId: world.assignedTableId,
        customerNameSnapshot: 'Maral',
        customerPhoneSnapshot: '+99365111111',
        guestsCount: 4,
        reservedFor: new Date(Date.now() + hoursFromNow * 3600_000),
        durationMinutes: 90,
        status: 'CONFIRMED',
        createdBy: null,
        ...extra,
      },
    });

  /// The booked table as the floor plan reports it.
  const cardOnFloorPlan = async (tableId = world.assignedTableId) => {
    const res = await request(server())
      .get('/tables/floor-plan')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);

    const tables = res.body.halls.flatMap((h: any) => h.tables);
    return tables.find((t: any) => t.id === tableId);
  };

  it('shows who booked it, for how many and when', async () => {
    const booking = await book(1);

    const card = await cardOnFloorPlan();

    expect(card.booking).toEqual({
      id: booking.id,
      reservedFor: booking.reservedFor.toISOString(),
      durationMinutes: 90,
      guestName: 'Maral',
      guestsCount: 4,
      seated: false,
    });
  });

  it('leaves a table nobody booked alone', async () => {
    await book(1);

    // Not "the floor is booked" — one card carries it and the others do not.
    expect((await cardOnFloorPlan(world.otherTableId)).booking).toBeNull();
  });

  it('says nothing while the booking is still hours away', async () => {
    // The same rule the hold follows: an evening booking must not paint the
    // table red through lunch.
    await book(5);

    expect((await cardOnFloorPlan()).booking).toBeNull();
  });

  it('says nothing once the booking has run its course', async () => {
    // Booked for three hours ago and ninety minutes long: long gone.
    await book(-3);

    expect((await cardOnFloorPlan()).booking).toBeNull();
  });

  it('keeps showing the party once they are sitting there', async () => {
    // The table is theirs either way; the card has to tell "they are here"
    // from "we are holding it", which is what a table fee turns on.
    await book(-0.5, { status: 'SEATED' });

    expect((await cardOnFloorPlan()).booking).toMatchObject({ seated: true });
  });

  it('is not fooled by a booking that was cancelled', async () => {
    await book(1, { status: 'CANCELLED' });

    expect((await cardOnFloorPlan()).booking).toBeNull();
  });

  it('shows the booking the table is sitting on, not the one after it', async () => {
    const now = await book(0.5, { customerNameSnapshot: 'Maral' });
    await book(4, { customerNameSnapshot: 'Aman' });

    const card = await cardOnFloorPlan();

    expect(card.booking.id).toBe(now.id);
    expect(card.booking.guestName).toBe('Maral');
  });

  it('reaches the table list the same way', async () => {
    // The cashier's table list is a second surface onto the same cards.
    const booking = await book(1);

    const res = await request(server())
      .get('/tables/tables')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);

    const card = res.body.find((t: any) => t.id === world.assignedTableId);
    expect(card.booking.id).toBe(booking.id);
  });

  it('reaches the guest tablet, which asks without a token', async () => {
    const booking = await book(1);

    const res = await request(server()).get('/public/floor-plan').expect(200);

    const tables = res.body.halls.flatMap((h: any) => h.tables);
    const card = tables.find((t: any) => t.id === world.assignedTableId);
    expect(card.booking.id).toBe(booking.id);
  });
});

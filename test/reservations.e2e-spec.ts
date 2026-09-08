import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// A guest books a table — by ringing the cafe, or from home through the
/// remote server, which lands the booking here by replication.
describe('reservations', () => {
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

  const at = (hoursFromNow: number) =>
    new Date(Date.now() + hoursFromNow * 3600_000).toISOString();

  const book = (body: Record<string, unknown> = {}) =>
    request(server())
      .post('/reservations')
      .set('Authorization', `Bearer ${token}`)
      .send({
        customerName: 'Aman',
        customerPhone: '+99365000000',
        reservedFor: at(3),
        guestsCount: 4,
        ...body,
      });

  const list = async (query: Record<string, string> = {}) => {
    const res = await request(server())
      .get('/reservations')
      .query(query)
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    return res.body as {
      id: string;
      status: string;
      tableId: string | null;
      guestsCount: number;
      table: { name: string } | null;
    }[];
  };

  const counts = async () => {
    const res = await request(server())
      .get('/reservations/counts')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    return res.body as { today: number; pending: number };
  };

  /// What a booking taken by the remote server looks like when it lands: no
  /// staff member behind it, no table yet, and nobody here has answered it.
  const arriveFromRemote = (reservedFor = at(4)) =>
    fixture.prisma.reservation.create({
      data: {
        branchId: world.branchId,
        customerNameSnapshot: 'Maral',
        customerPhoneSnapshot: '+99365111111',
        guestsCount: 2,
        reservedFor: new Date(reservedFor),
        status: 'PENDING',
        createdBy: null,
      },
    });

  it('takes a booking at the till, already confirmed', async () => {
    const res = await book().expect(201);

    // The person who took it is the person who decides there is room.
    expect(res.body.status).toBe('CONFIRMED');
    expect(res.body.customerNameSnapshot).toBe('Aman');
    expect(res.body.guestsCount).toBe(4);
    expect(res.body.tableId).toBeNull();
  });

  it('keeps a booking that nobody here took', async () => {
    // The column used to be NOT NULL, which is what a guest booking from home
    // has no answer for.
    const booking = await arriveFromRemote();

    expect(booking.createdBy).toBeNull();
    expect((await list())[0].id).toBe(booking.id);
  });

  it('counts what is expected today and what is unanswered', async () => {
    await book();
    await arriveFromRemote();
    // Next week: still unanswered, but not today's problem.
    await fixture.prisma.reservation.create({
      data: {
        branchId: world.branchId,
        customerNameSnapshot: 'Later',
        customerPhoneSnapshot: '+99365222222',
        reservedFor: new Date(Date.now() + 7 * 24 * 3600_000),
        status: 'PENDING',
        createdBy: null,
      },
    });

    expect(await counts()).toEqual({ today: 2, pending: 2 });
  });

  it('gives a booking a table and confirms it', async () => {
    const booking = await arriveFromRemote();

    await request(server())
      .patch(`/reservations/${booking.id}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ tableId: world.assignedTableId })
      .expect(200);
    const res = await request(server())
      .post(`/reservations/${booking.id}/confirm`)
      .set('Authorization', `Bearer ${token}`)
      .expect(201);

    expect(res.body.status).toBe('CONFIRMED');
    expect(res.body.table.name).toBe('Table 1');
    expect((await counts()).pending).toBe(0);
  });

  it('will not hold a table that is inside a banquet', async () => {
    await request(server())
      .post(`/tables/tables/${world.assignedTableId}/join`)
      .set('Authorization', `Bearer ${token}`)
      .send({ tableIds: [world.otherTableId] })
      .expect(201);

    const res = await book({ tableId: world.otherTableId }).expect(400);
    expect(res.body.message).toContain('joined');
  });

  it('seats the guests when they arrive, and fills the table', async () => {
    const booking = await book({ tableId: world.assignedTableId }).expect(201);

    const res = await request(server())
      .post(`/reservations/${booking.body.id}/seat`)
      .set('Authorization', `Bearer ${token}`)
      .expect(201);

    expect(res.body.status).toBe('SEATED');
    expect(
      (
        await fixture.prisma.diningTable.findUniqueOrThrow({
          where: { id: world.assignedTableId },
        })
      ).status,
    ).toBe('OCCUPIED');
  });

  it('will not seat a booking with nowhere to sit', async () => {
    const booking = await book().expect(201);

    const res = await request(server())
      .post(`/reservations/${booking.body.id}/seat`)
      .set('Authorization', `Bearer ${token}`)
      .expect(400);
    expect(res.body.message).toContain('table');
  });

  it('turns a booking down and keeps the reason with it', async () => {
    const booking = await arriveFromRemote();

    const res = await request(server())
      .post(`/reservations/${booking.id}/cancel`)
      .set('Authorization', `Bearer ${token}`)
      .send({ reason: 'Полная посадка' })
      .expect(201);

    expect(res.body.status).toBe('CANCELLED');
    expect(res.body.notes).toContain('Полная посадка');
    expect((await counts()).today).toBe(0);
  });

  it('writes off a booking nobody came to', async () => {
    const booking = await book({ tableId: world.assignedTableId }).expect(201);

    const res = await request(server())
      .post(`/reservations/${booking.body.id}/no-show`)
      .set('Authorization', `Bearer ${token}`)
      .expect(201);

    expect(res.body.status).toBe('NO_SHOW');
  });

  it('will not work a booking that is already history', async () => {
    const booking = await book().expect(201);
    await request(server())
      .post(`/reservations/${booking.body.id}/cancel`)
      .set('Authorization', `Bearer ${token}`)
      .send({})
      .expect(201);

    await request(server())
      .post(`/reservations/${booking.body.id}/confirm`)
      .set('Authorization', `Bearer ${token}`)
      .expect(400);
  });

  it('opens the book on today, not on last month', async () => {
    await fixture.prisma.reservation.create({
      data: {
        branchId: world.branchId,
        customerNameSnapshot: 'Yesterday',
        customerPhoneSnapshot: '+99365333333',
        reservedFor: new Date(Date.now() - 2 * 24 * 3600_000),
        status: 'COMPLETED',
        createdBy: null,
      },
    });
    await book();

    const book_ = await list();
    expect(book_.map((r) => r.guestsCount)).toEqual([4]);
  });

  it('can still be asked for a day that has passed', async () => {
    const long = new Date(Date.now() - 2 * 24 * 3600_000);
    await fixture.prisma.reservation.create({
      data: {
        branchId: world.branchId,
        customerNameSnapshot: 'Yesterday',
        customerPhoneSnapshot: '+99365333333',
        reservedFor: long,
        status: 'COMPLETED',
        createdBy: null,
      },
    });

    const past = await list({ from: new Date(Date.now() - 3 * 24 * 3600_000).toISOString() });
    expect(past).toHaveLength(1);
  });

  it('keeps the book away from someone with no floor rights', async () => {
    const cookToken = fixture.tokenFor(world.kitchenCtx);

    await request(server())
      .get('/reservations')
      .set('Authorization', `Bearer ${cookToken}`)
      .expect(403);
  });
});

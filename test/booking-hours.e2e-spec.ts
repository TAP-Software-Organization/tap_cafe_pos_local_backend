import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// A booking outside the hours the cafe keeps is one nobody will be there for.
///
/// The guest apps ought to offer only real slots, but a booking also arrives
/// from a waiter's tablet and over replication, and the server is the only
/// place that sees all three — so the rule lives here rather than in a form.
describe('a booking has to fall inside the cafe’s hours', () => {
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

  /// A date far enough ahead that "today" can never make these flaky.
  const DAY = { year: 2027, month: 3, day: 10 };

  /// Turkmenistan keeps UTC+5 the whole year — no daylight saving to look up,
  /// so the offset is a constant and these instants are exact.
  const ASHGABAT = 5;

  /// The UTC instant that reads as `hh:mm` in Ashgabat on DAY.
  const localTime = (hh: number, mm = 0) =>
    new Date(Date.UTC(DAY.year, DAY.month - 1, DAY.day, hh - ASHGABAT, mm)).toISOString();

  /// Which weekday DAY is, in the branch's own calendar.
  const weekday = new Date(Date.UTC(DAY.year, DAY.month - 1, DAY.day)).getUTCDay();

  const setHours = (
    opensAt: string,
    closesAt: string,
    { isClosed = false, on = weekday }: { isClosed?: boolean; on?: number } = {},
  ) =>
    fixture.prisma.branchHours.create({
      data: { branchId: world.branchId, weekday: on, opensAt, closesAt, isClosed },
    });

  const book = (reservedFor: string) =>
    request(server())
      .post('/reservations')
      .set('Authorization', `Bearer ${token}`)
      .send({
        customerName: 'Aman',
        customerPhone: '+99365000000',
        guestsCount: 4,
        reservedFor,
      });

  describe('an ordinary day', () => {
    beforeEach(() => setHours('11:00', '23:00'));

    it('takes a booking in the middle of service', async () => {
      await book(localTime(19)).expect(201);
    });

    it('takes one the minute the doors open', async () => {
      await book(localTime(11)).expect(201);
    });

    it('refuses one before opening, and says when it opens', async () => {
      const res = await book(localTime(9, 30)).expect(400);

      expect(String(res.body.message)).toContain('11:00');
      expect(String(res.body.message)).toContain('23:00');
      expect(String(res.body.message)).toContain('09:30');
    });

    it('refuses one after closing — the 01:00 booking this came from', async () => {
      await book(localTime(1)).expect(400);
    });

    it('refuses one exactly at closing time, when the last guest is leaving', async () => {
      await book(localTime(23)).expect(400);
    });
  });

  describe('a day the cafe is shut', () => {
    beforeEach(() => setHours('00:00', '00:00', { isClosed: true }));

    it('refuses the booking and says so', async () => {
      const res = await book(localTime(19)).expect(400);

      expect(String(res.body.message)).toMatch(/closed/i);
    });
  });

  describe('a kitchen that closes after midnight', () => {
    // 18:00–02:00 is one range that wraps, not two.
    beforeEach(() => setHours('18:00', '02:00'));

    it('takes a booking before midnight', async () => {
      await book(localTime(23)).expect(201);
    });

    it('takes one after midnight, while the cafe is still open', async () => {
      await book(localTime(1)).expect(201);
    });

    it('refuses one in the small hours after closing', async () => {
      await book(localTime(3)).expect(400);
    });

    it('refuses one in the afternoon, before it opens', async () => {
      await book(localTime(15)).expect(400);
    });
  });

  describe('when the cafe has not said', () => {
    it('takes any hour while no hours are configured at all', async () => {
      // Refusing every booking because nobody filled the form in would be
      // worse than accepting an odd hour.
      await book(localTime(3)).expect(201);
    });

    it('takes any hour on a weekday that was never filled in', async () => {
      await setHours('11:00', '23:00', { on: (weekday + 1) % 7 });

      await book(localTime(3)).expect(201);
    });
  });

  describe('the branch’s own clock', () => {
    beforeEach(() => setHours('11:00', '23:00'));

    it('judges by Ashgabat, not by UTC', async () => {
      // 20:00 in Ashgabat is 15:00 UTC. A server reading the raw UTC hour
      // would call this fine either way — so the telling case is the other
      // side: 07:00 UTC is midday locally and must be accepted, while the
      // same wall-clock 07:00 locally is before opening and must not.
      await book(localTime(12)).expect(201);
      await book(localTime(7)).expect(400);
    });
  });

  describe('moving a booking', () => {
    beforeEach(() => setHours('11:00', '23:00'));

    it('has to clear the same bar as making one', async () => {
      const made = await book(localTime(19)).expect(201);

      await request(server())
        .patch(`/reservations/${made.body.id}`)
        .set('Authorization', `Bearer ${token}`)
        .send({ reservedFor: localTime(3) })
        .expect(400);
    });

    it('still allows a move inside the hours', async () => {
      const made = await book(localTime(19)).expect(201);

      await request(server())
        .patch(`/reservations/${made.body.id}`)
        .set('Authorization', `Bearer ${token}`)
        .send({ reservedFor: localTime(20) })
        .expect(200);
    });
  });
});

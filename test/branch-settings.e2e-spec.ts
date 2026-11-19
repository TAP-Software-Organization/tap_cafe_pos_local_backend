import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// The settings a cafe keeps about itself: what delivery costs, when the
/// doors are open, which orders it is taking.
///
/// The columns have been on the box all along — the branch row syncs with the
/// server, which has had screens for these for weeks — but nothing here could
/// read or write them, so every one of them sat at its default and the
/// manager had no way to find out.
describe('the settings a branch keeps about itself', () => {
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
  const auth = <T extends request.Test>(r: T) =>
    r.set('Authorization', `Bearer ${token}`);

  const read = () => auth(request(server()).get('/settings'));
  const write = (body: Record<string, unknown>) =>
    auth(request(server()).patch('/settings')).send(body);

  // Ведёт ли филиал склад. Касса читает это из настроек, чтобы не требовать
  // техкарту там, где склада нет: правило техкарт условное с миграции
  // `stock_is_optional`, а экран блюда об этом узнать было неоткуда и
  // требовал карту у всех — у филиала без склада блюдо не заводилось совсем.
  describe('ведёт ли филиал склад', () => {
    it('по умолчанию выключен, и настройки так и говорят', async () => {
      const res = await read().expect(200);
      expect(res.body.stockEnabled).toBe(false);
    });

    it('включённый склад виден в настройках', async () => {
      await fixture.prisma.branch.update({
        where: { id: world.branchId },
        data: { stockEnabled: true },
      });

      const res = await read().expect(200);
      expect(res.body.stockEnabled).toBe(true);
    });
  });

  describe('delivery', () => {
    it('keeps what the manager set, and says it in money', async () => {
      await write({
        deliveryFee: 12.5,
        minOrder: 40,
        freeDeliveryFrom: 100,
        deliveryEtaMin: 20,
        deliveryEtaMax: 45,
        deliveryRadiusKm: 7.5,
        courierFee: 3,
      }).expect(200);

      const res = await read().expect(200);

      expect(res.body).toMatchObject({
        deliveryFee: '12.50',
        minOrder: '40.00',
        freeDeliveryFrom: '100.00',
        deliveryEtaMin: 20,
        deliveryEtaMax: 45,
        deliveryRadiusKm: '7.50',
        courierFee: '3.00',
      });
    });

    it('lets the free-delivery line be taken off again', async () => {
      await write({ freeDeliveryFrom: 100 }).expect(200);

      await write({ freeDeliveryFrom: null }).expect(200);

      expect((await read().expect(200)).body.freeDeliveryFrom).toBeNull();
    });

    it('refuses a radius of nothing, which would refuse every address', async () => {
      await write({ deliveryRadiusKm: 0 }).expect(400);
    });
  });

  describe('which orders the branch is taking', () => {
    it('remembers the switches', async () => {
      await write({
        dineInEnabled: false,
        deliveryEnabled: true,
        takeawayEnabled: false,
      }).expect(200);

      expect((await read().expect(200)).body).toMatchObject({
        dineInEnabled: false,
        deliveryEnabled: true,
        takeawayEnabled: false,
      });
    });

    it('holds a pause that has not run out yet', async () => {
      const until = new Date(Date.now() + 3_600_000).toISOString();

      await write({ ordersPausedUntil: until }).expect(200);

      expect((await read().expect(200)).body.ordersPausedUntil).toBe(until);
    });

    it('reads a pause whose time has passed as no pause at all', async () => {
      // Nobody has to remember to lift it, which is the thing a plain switch
      // always fails at on a busy night.
      await write({
        ordersPausedUntil: new Date(Date.now() - 60_000).toISOString(),
      }).expect(200);

      expect((await read().expect(200)).body.ordersPausedUntil).toBeNull();
    });
  });

  describe('booking rules', () => {
    it('keeps them', async () => {
      await write({
        acceptsReservations: false,
        allowsPreorder: false,
        bookingSlotMinutes: 15,
        bookingHorizonDays: 30,
        tableHoldMinutes: 20,
        lastSeatingMinutes: 45,
      }).expect(200);

      expect((await read().expect(200)).body).toMatchObject({
        acceptsReservations: false,
        allowsPreorder: false,
        bookingSlotMinutes: 15,
        bookingHorizonDays: 30,
        tableHoldMinutes: 20,
        lastSeatingMinutes: 45,
      });
    });

    it('takes only the three slot lengths the server allows', async () => {
      await write({ bookingSlotMinutes: 20 }).expect(400);
    });

    it('cleans the holidays on the way in', async () => {
      await write({
        specialDays: [
          { date: '2027-01-01', closed: true, note: 'New Year' },
          { date: 'not a date', closed: true },
          { date: '2027-01-01', closed: false, opensAt: '12:00', closesAt: '18:00' },
        ],
      }).expect(200);

      // One row per date — the later one wins — and the unreadable one is
      // dropped rather than stored for every screen to survive.
      expect((await read().expect(200)).body.specialDays).toEqual([
        { date: '2027-01-01', closed: false, opensAt: '12:00', closesAt: '18:00', note: null },
      ]);
    });
  });

  /// The switches apply to the guest, not to the staff. The server draws the
  /// same line: a cashier takes a phone order whatever the website is doing,
  /// but a tablet in a guest's hands is the cafe speaking.
  describe('what the guest tablet is allowed to send', () => {
    const guestOrders = () =>
      request(server())
        .post('/public/orders')
        .send({
          tableId: world.assignedTableId,
          items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
        });

    it('takes the order while nothing is paused', async () => {
      await guestOrders().expect(201);
    });

    it('turns the tablet away while the kitchen is paused', async () => {
      await write({
        ordersPausedUntil: new Date(Date.now() + 3_600_000).toISOString(),
      }).expect(200);

      const res = await guestOrders().expect(400);

      expect(String(res.body.message)).toMatch(/paused/i);
    });

    it('takes it again once the pause has run out', async () => {
      await write({
        ordersPausedUntil: new Date(Date.now() - 60_000).toISOString(),
      }).expect(200);

      await guestOrders().expect(201);
    });

    it('turns the tablet away when the branch is not serving tables', async () => {
      await write({ dineInEnabled: false }).expect(200);

      await guestOrders().expect(400);
    });

    it('still lets the till take an order the tablet is refused', async () => {
      // delivery_enabled is false by default on every branch there is, so a
      // till that read these switches would have refused every delivery
      // order ever placed.
      await write({ dineInEnabled: false, ordersPausedUntil: new Date(Date.now() + 3_600_000).toISOString() }).expect(200);

      await auth(request(server()).post('/orders'))
        .send({
          orderType: 'DINE_IN',
          tableId: world.assignedTableId,
          items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
        })
        .expect(201);
    });
  });

  describe('opening hours', () => {
    const hours = () => auth(request(server()).get('/settings/hours'));
    const setHours = (rows: unknown[]) =>
      auth(request(server()).put('/settings/hours')).send({ hours: rows });

    it('keeps a lunch break — two ranges on one day', async () => {
      await setHours([
        { weekday: 1, opensAt: '11:00', closesAt: '15:00' },
        { weekday: 1, opensAt: '18:00', closesAt: '23:00' },
      ]).expect(200);

      const res = await hours().expect(200);

      expect(res.body.hours).toEqual([
        { weekday: 1, opensAt: '11:00', closesAt: '15:00', isClosed: false },
        { weekday: 1, opensAt: '18:00', closesAt: '23:00', isClosed: false },
      ]);
    });

    it('refuses two ranges that overlap', async () => {
      const res = await setHours([
        { weekday: 1, opensAt: '11:00', closesAt: '16:00' },
        { weekday: 1, opensAt: '15:00', closesAt: '23:00' },
      ]).expect(400);

      expect(String(res.body.message)).toMatch(/overlap/i);
    });

    it('refuses a closed day that also carries hours', async () => {
      await setHours([
        { weekday: 1, opensAt: '00:00', closesAt: '00:00', isClosed: true },
        { weekday: 1, opensAt: '11:00', closesAt: '23:00' },
      ]).expect(400);
    });

    it('replaces the week rather than adding to it', async () => {
      await setHours([{ weekday: 1, opensAt: '11:00', closesAt: '23:00' }]).expect(200);

      await setHours([{ weekday: 2, opensAt: '09:00', closesAt: '17:00' }]).expect(200);

      expect((await hours().expect(200)).body.hours).toEqual([
        { weekday: 2, opensAt: '09:00', closesAt: '17:00', isClosed: false },
      ]);
    });

    it('says the doors are open when nothing has been filled in', async () => {
      // A cafe that has never filled this in has been trading all along;
      // shutting it on first sight of an empty table would be a strange way
      // to introduce the feature.
      expect((await hours().expect(200)).body).toMatchObject({ isOpen: true });
    });

    it('says when the branch next opens while it is shut', async () => {
      const closedAllWeek = [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({
        weekday,
        opensAt: '00:00',
        closesAt: '00:00',
        isClosed: true,
      }));
      await setHours(closedAllWeek).expect(200);

      expect((await hours().expect(200)).body).toMatchObject({ isOpen: false });
    });
  });
});

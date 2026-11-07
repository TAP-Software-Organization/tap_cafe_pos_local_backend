import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import request from 'supertest';
import { LicenceService } from '../src/modules/licence/licence.service';
import { DAY_MS } from '../src/modules/licence/licence-rules';
import { LICENCE_CLOCK, LicenceClock, LicenceTime } from '../src/modules/licence/licence-time';
import { SyncEngineService } from '../src/modules/sync/sync-engine.service';
import { OutboxEntry } from '../src/modules/sync/sync.types';
import { AppFixture } from './app-fixture';
import { throwawayIssuer } from './licence-issuer';
import { TestWorld, buildWorld } from './seed-fixture';

const HOUR = 60 * 60 * 1000;

/// The promise made to cafes, end to end on a real box: when a licence has run
/// out, new orders stop at the next shift and nothing already under way is cut.
describe('the box licence', () => {
  const previous = {
    path: process.env.SYNC_CONFIG_PATH,
    key: process.env.LICENCE_PUBLIC_KEY,
    branch: process.env.LOCAL_BRANCH_ID,
  };

  afterAll(() => {
    const restore = (name: string, value?: string) => {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    };
    restore('SYNC_CONFIG_PATH', previous.path);
    restore('LICENCE_PUBLIC_KEY', previous.key);
    restore('LOCAL_BRANCH_ID', previous.branch);
  });

  describe('switched on', () => {
    const issuer = throwawayIssuer();
    const fixture = new AppFixture();
    let dir: string;
    let world: TestWorld;
    let token: string;
    let licence: LicenceService;
    let clock: LicenceClock;

    const realNow = Date.now();
    let serial = 0;

    beforeAll(async () => {
      dir = mkdtempSync(join(tmpdir(), 'box-licence-e2e-'));
      process.env.SYNC_CONFIG_PATH = join(dir, 'sync-config.json');
      process.env.LICENCE_PUBLIC_KEY = issuer.publicKeyPem;
      await fixture.start();
      licence = fixture.app.get(LicenceService);
      clock = fixture.app.get(LICENCE_CLOCK);
    });

    afterAll(async () => {
      await fixture.stop();
      rmSync(dir, { recursive: true, force: true });
    });

    beforeEach(async () => {
      await fixture.reset();
      world = await buildWorld(fixture.prisma);
      process.env.LOCAL_BRANCH_ID = world.branchId;
      token = fixture.tokenFor(world.cashierCtx);
      rmSync(join(dir, 'licence.json'), { force: true });
      clock.now = () => realNow;
      // A box that has never held a licence. Booting the whole app for every
      // test to get this would take minutes.
      Object.assign(licence, { time: new LicenceTime(clock, null) });
    });

    const server = () => fixture.app.getHttpServer();
    const staff = (t: string, method: 'get' | 'post' | 'patch', url: string) =>
      request(server())[method](url).set('Authorization', `Bearer ${t}`);
    const item = () => ({ itemType: 'DISH', dishId: world.dishId, quantity: 1 });

    const dineIn = (tableId = world.assignedTableId, t = token) =>
      staff(t, 'post', '/orders').send({ orderType: 'DINE_IN', tableId, items: [item()] });
    const fromTablet = (tableId = world.otherTableId) =>
      request(server()).post('/public/orders').send({ tableId, items: [item()] });

    /// A box whose licence runs out at `validUntil`, read at `at`.
    function licensedUntil(validUntil: number, at = validUntil - DAY_MS): void {
      const issuedAt = validUntil - 30 * DAY_MS + ++serial;
      clock.now = () => issuedAt;
      expect(licence.accept(issuer.licence(world.branchId, issuedAt, validUntil), 'cloud')).toBe(
        'ADOPTED',
      );
      goTo(at);
    }

    /// Time really passing: the clock nobody can set moves along with the other.
    function goTo(at: number): void {
      const moved = Math.max(0, at - clock.now());
      const mono = clock.mono() + moved;
      clock.mono = () => mono;
      clock.now = () => at;
      licence.status();
    }

    /// BLOCKED began 6 hours ago, and the world's shift opened after that.
    function blockedHoursAgo(): void {
      const validUntil = realNow - 21 * DAY_MS - 6 * HOUR;
      licensedUntil(validUntil);
      goTo(validUntil + 21 * DAY_MS);
      goTo(realNow);
    }

    function openedAt(at: number) {
      return fixture.prisma.shift.update({
        where: { id: world.shiftId },
        data: { openedAt: new Date(at) },
      });
    }

    const expectRefusal = (res: request.Response) => {
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('LICENCE_EXPIRED');
      expect(res.body.message).toMatch(/Check the date on the till.*contact Zakazet/);
    };

    describe('every way of opening a new order, once BLOCKED', () => {
      beforeEach(() => blockedHoursAgo());

      it('the till', async () => {
        expectRefusal(await dineIn());
      });

      it('the waiter', async () => {
        expectRefusal(await dineIn(world.assignedTableId, fixture.tokenFor(world.waiterCtx)));
      });

      it('the table tablet', async () => {
        expectRefusal(await fromTablet());
      });

      it('takeaway', async () => {
        expectRefusal(
          await staff(token, 'post', '/orders').send({ orderType: 'TAKEAWAY', items: [item()] }),
        );
      });

      it('delivery by phone', async () => {
        expectRefusal(
          await staff(token, 'post', '/orders').send({
            orderType: 'DELIVERY',
            deliveryAddress: 'Ashgabat',
            items: [item()],
          }),
        );
      });

      it('leaves nothing behind', async () => {
        await dineIn();
        await fromTablet();

        expect(await fixture.prisma.order.count()).toBe(0);
        expect(
          (await fixture.prisma.shift.findUniqueOrThrow({ where: { id: world.shiftId } }))
            .lastOrderNumber,
        ).toBe(0);
      });
    });

    describe('what is never cut', () => {
      let orderId: string;
      let total: number;

      beforeEach(async () => {
        const opened = await dineIn().expect(201);
        orderId = opened.body.id;
        total = Number(opened.body.total);
        blockedHoursAgo();
        expectRefusal(await dineIn(world.otherTableId));
      });

      const pay = () =>
        staff(token, 'post', `/orders/${orderId}/payments`).send({ type: 'CASH', amount: total });

      it('adds to an open order', async () => {
        await staff(token, 'post', `/orders/${orderId}/items`).send(item()).expect(201);
      });

      it('takes a second trip to the same table, onto the same order', async () => {
        const res = await dineIn().expect(201);

        expect(res.body.id).toBe(orderId);
        expect(res.body.items).toHaveLength(2);
      });

      it('takes a guest ordering more from the tablet at that table', async () => {
        const res = await fromTablet(world.assignedTableId).expect(201);

        expect(res.body.id).toBe(orderId);
      });

      it('pays and closes it', async () => {
        await pay().expect(201);

        const order = await fixture.prisma.order.findUniqueOrThrow({ where: { id: orderId } });
        expect(order.orderStatus).toBe('CLOSED');
      });

      it('closes the shift, and opens the next one', async () => {
        await pay().expect(201);
        await staff(token, 'post', '/shifts/close').send({ closingCash: 10 }).expect(201);
        await staff(token, 'post', '/shifts/open').send({ openingCash: 10 }).expect(201);

        // A new shift, so the rule that was waiting for one now applies.
        expectRefusal(await dineIn());
      });

      it('still lets the books be read', async () => {
        const reports = await fixture.prisma.permission.create({
          data: { name: 'reports.view', groupName: 'reports' },
        });
        await fixture.prisma.rolePermission.create({
          data: { roleId: world.cashierCtx.roleId, permissionId: reports.id },
        });

        await staff(token, 'get', '/orders').expect(200);
        await staff(token, 'get', `/orders/${orderId}`).expect(200);
        await staff(token, 'get', '/shifts/current').expect(200);
        await staff(token, 'get', '/reports/summary').expect(200);
      });

      it('still prices a basket', async () => {
        await staff(token, 'post', '/orders/quote').send({ items: [item()] }).expect(201);
      });
    });

    describe('an order that arrives from the cloud', () => {
      const id = '33333333-3333-4333-8333-333333333333';
      const arrival = (): OutboxEntry => ({
        id: 1n,
        tableName: 'orders',
        rowPk: JSON.stringify({ id }),
        op: 'INSERT',
        payload: {
          id,
          branch_id: world.branchId,
          tenant_id: world.tenantId,
          order_number: 900,
          order_type: 'DELIVERY',
          order_status: 'PENDING',
          delivery_address: 'Ashgabat, Garassyzlyk 145',
          subtotal: '50',
          total: '50',
          delivery_fee: 0,
          created_at: new Date().toISOString(),
        },
        rowVersion: 1,
        origin: 'remote',
        occurredAt: new Date(),
      });

      it('lands, can be accepted and can be paid while BLOCKED', async () => {
        blockedHoursAgo();

        await fixture.app.get(SyncEngineService).apply([arrival()]);

        const landed = await fixture.prisma.order.findUnique({ where: { id } });
        expect(landed?.orderStatus).toBe('PENDING');

        await staff(token, 'post', `/orders/${id}/accept`).expect(201);
        await staff(token, 'post', `/orders/${id}/payments`)
          .send({ type: 'CASH', amount: 50 })
          .expect(201);
      });
    });

    describe('a shift open across day 22', () => {
      const validUntil = realNow - 20 * DAY_MS;
      const began = validUntil + 21 * DAY_MS;

      beforeEach(async () => {
        licensedUntil(validUntil);
        await openedAt(began - 2 * HOUR);
        goTo(began);
      });

      it('goes on taking new orders', async () => {
        goTo(began + 23 * HOUR);

        expect((await licence.status()).state).toBe('BLOCKED');
        await dineIn().expect(201);
        await fromTablet().expect(201);
      });

      it('stops after 24 hours', async () => {
        goTo(began + 24 * HOUR + 1);

        expectRefusal(await dineIn());
        expectRefusal(await fromTablet());
      });
    });

    describe('the rungs below BLOCKED', () => {
      it.each([
        ['WARNING', -6.5],
        ['GRACE', 6.5],
        ['LIMITED', 20.5],
      ])('%s takes new orders', async (state, days) => {
        const validUntil = realNow + 60 * DAY_MS;
        licensedUntil(validUntil, validUntil + days * DAY_MS);

        const res = await staff(token, 'get', '/licence/status').expect(200);

        expect(res.body.state).toBe(state);
        await dineIn().expect(201);
      });
    });

    it('with a key and no licence yet, works as it always has', async () => {
      const res = await staff(token, 'get', '/licence/status').expect(200);

      expect(res.body).toEqual({ state: 'NONE', daysLeft: null, validUntil: null });
      await dineIn().expect(201);
    });

    it('ignores a forged file rather than acting on it', async () => {
      blockedHoursAgo();
      writeFileSync(
        join(dir, 'licence.json'),
        JSON.stringify(throwawayIssuer().licence(world.branchId, 1, 2)),
      );

      await dineIn().expect(201);
    });

    it('takes the ladder off when the cloud stops enforcing, keeping the file', async () => {
      blockedHoursAgo();
      expectRefusal(await dineIn());

      licence.standDown();

      await dineIn().expect(201);
      const res = await staff(token, 'get', '/licence/status').expect(200);
      expect(res.body.state).toBe('NOT_ENFORCED');
      expect(existsSync(join(dir, 'licence.json'))).toBe(true);
    });

    it('keeps the shift that was open through a wrong date typed in', async () => {
      const validUntil = realNow + 20 * DAY_MS;
      licensedUntil(validUntil, realNow);
      await openedAt(realNow - HOUR);

      clock.now = () => realNow + 400 * DAY_MS;

      await dineIn().expect(201);
      expect((await staff(token, 'get', '/licence/status')).body.state).toBe('OK');
    });

    it('keeps taking orders on a shift opened after a wrong date typed in', async () => {
      const validUntil = realNow + 20 * DAY_MS;
      licensedUntil(validUntil, realNow);
      clock.now = () => realNow + 400 * DAY_MS;
      await openedAt(clock.now());

      await dineIn().expect(201);
    });

    it('keeps a shift going when a real power-off is believed in the middle of it', async () => {
      // Far enough back that the date is past the licence's ceiling, as a box
      // off for weeks usually is.
      const validUntil = realNow - 25 * DAY_MS;
      licensedUntil(validUntil, validUntil - 10 * DAY_MS);
      const stored = (licence as unknown as { time: LicenceTime }).time.stored();
      clock.now = () => realNow - 16 * HOUR;
      Object.assign(licence, { time: new LicenceTime(clock, stored) });
      licence.status();
      goTo(realNow);
      await openedAt(realNow);
      await dineIn().expect(201);

      goTo(realNow + 8 * HOUR);

      expect((await staff(token, 'get', '/licence/status')).body.state).toBe('BLOCKED');
      await dineIn(world.otherTableId).expect(201);

      goTo(realNow + 32 * HOUR + 1);

      await staff(token, 'post', '/orders')
        .send({ orderType: 'TAKEAWAY', items: [item()] })
        .expect(403);
    });

    describe('GET /licence/status', () => {
      it('wants a login', async () => {
        await request(server()).get('/licence/status').expect(401);
      });

      it('answers anyone logged in, with no right of their own needed', async () => {
        const validUntil = realNow + 3 * DAY_MS;
        licensedUntil(validUntil, realNow);

        const res = await staff(fixture.tokenFor(world.kitchenCtx), 'get', '/licence/status').expect(
          200,
        );

        expect(res.body).toEqual({
          state: 'WARNING',
          daysLeft: 3,
          validUntil: new Date(validUntil).toISOString(),
        });
      });
    });

    describe('POST /licence/import', () => {
      const fresh = () =>
        issuer.licence(world.branchId, realNow + ++serial, realNow + 30 * DAY_MS);

      it('wants a login', async () => {
        await request(server()).post('/licence/import').send(fresh()).expect(401);
      });

      it('wants settings.manage', async () => {
        await staff(fixture.tokenFor(world.kitchenCtx), 'post', '/licence/import')
          .send(fresh())
          .expect(403);
      });

      it('reopens a blocked box', async () => {
        blockedHoursAgo();
        expectRefusal(await dineIn());

        const res = await staff(token, 'post', '/licence/import').send(fresh()).expect(201);

        expect(res.body.state).toBe('OK');
        await dineIn().expect(201);
      });

      it('does not reopen a lapsed box for an old file nobody used', async () => {
        const validUntil = realNow - 21 * DAY_MS - 6 * HOUR;
        blockedHoursAgo();
        const old = issuer.licence(world.branchId, validUntil + 2 * DAY_MS, validUntil);

        await staff(token, 'post', '/licence/import').send(old).expect(201);

        expectRefusal(await dineIn());
      });

      it('gives the same answer for the same file twice', async () => {
        const file = fresh();

        await staff(token, 'post', '/licence/import').send(file).expect(201);
        await staff(token, 'post', '/licence/import').send(file).expect(201);
      });

      it('turns down a forgery, and says so', async () => {
        const forged = throwawayIssuer().licence(world.branchId, realNow, realNow + DAY_MS);

        const res = await staff(token, 'post', '/licence/import').send(forged).expect(400);

        expect(res.body.code).toBe('LICENCE_INVALID');
      });

      it('turns down a shorter one, and says so', async () => {
        await staff(token, 'post', '/licence/import').send(fresh()).expect(201);
        const shorter = issuer.licence(world.branchId, realNow + ++serial, realNow + DAY_MS);

        const res = await staff(token, 'post', '/licence/import').send(shorter).expect(409);

        expect(res.body.code).toBe('LICENCE_SHORTER');
      });

      it('turns down anything else in the body', async () => {
        await staff(token, 'post', '/licence/import').send({ payload: 'x' }).expect(400);
      });
    });
  });

  describe('with no key on the box', () => {
    const issuer = throwawayIssuer();
    const fixture = new AppFixture();
    let dir: string;
    let world: TestWorld;
    let token: string;

    beforeAll(async () => {
      dir = mkdtempSync(join(tmpdir(), 'box-licence-off-e2e-'));
      process.env.SYNC_CONFIG_PATH = join(dir, 'sync-config.json');
      delete process.env.LICENCE_PUBLIC_KEY;
      await fixture.start();
    });

    afterAll(async () => {
      await fixture.stop();
      rmSync(dir, { recursive: true, force: true });
    });

    beforeEach(async () => {
      await fixture.reset();
      world = await buildWorld(fixture.prisma);
      process.env.LOCAL_BRANCH_ID = world.branchId;
      token = fixture.tokenFor(world.cashierCtx);
    });

    const server = () => fixture.app.getHttpServer();

    it('behaves exactly as it did, even with an expired file lying there', async () => {
      const long = Date.now() - 100 * DAY_MS;
      writeFileSync(
        join(dir, 'licence.json'),
        JSON.stringify(issuer.licence(world.branchId, long - 30 * DAY_MS, long)),
      );

      await request(server())
        .post('/orders')
        .set('Authorization', `Bearer ${token}`)
        .send({
          orderType: 'DINE_IN',
          tableId: world.assignedTableId,
          items: [{ itemType: 'DISH', dishId: world.dishId, quantity: 1 }],
        })
        .expect(201);
    });

    it('says it is off', async () => {
      const res = await request(server())
        .get('/licence/status')
        .set('Authorization', `Bearer ${token}`)
        .expect(200);

      expect(res.body).toEqual({ state: 'OFF', daysLeft: null, validUntil: null });
    });

    it('will not take a licence', async () => {
      const res = await request(server())
        .post('/licence/import')
        .set('Authorization', `Bearer ${token}`)
        .send(issuer.licence(world.branchId, Date.now(), Date.now() + DAY_MS))
        .expect(409);

      expect(res.body.code).toBe('LICENCE_OFF');
    });
  });
});

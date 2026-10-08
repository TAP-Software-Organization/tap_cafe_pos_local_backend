import request from 'supertest';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';

/// The password a waiter types into a menu tablet to reach the controls a
/// guest must not touch. One for the whole branch, set in the console.
///
/// Checked on the server because the only way a tablet could check it is to
/// hold it, and that tablet is handed to guests.
describe('the menu password', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let token: string;

  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    token = fixture.tokenFor(world.cashierCtx);
    // The public routes resolve the branch the way a box does — from the
    // environment. The box's own .env names a branch this test database has
    // never heard of.
    process.env.LOCAL_BRANCH_ID = world.branchId;
    delete process.env.SYNC_BRANCH_ID;
  });

  afterEach(() => {
    delete process.env.LOCAL_BRANCH_ID;
  });

  const server = () => fixture.app.getHttpServer();

  const setPassword = (menuPassword: string | null) =>
    request(server())
      .patch('/settings')
      .set('Authorization', `Bearer ${token}`)
      .send({ menuPassword })
      .expect(200);

  const unlock = (password: string) =>
    request(server()).post('/public/menu/unlock').send({ password });

  const settings = () =>
    request(server())
      .get('/settings')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);

  it('lets the right password through', async () => {
    await setPassword('ofisiant2026');

    const res = await unlock('ofisiant2026').expect(201);

    expect(res.body).toEqual({ ok: true, reason: null });
  });

  it('turns the wrong one away', async () => {
    await setPassword('ofisiant2026');

    const res = await unlock('ofisiant2025').expect(201);

    expect(res.body).toEqual({ ok: false, reason: 'WRONG' });
  });

  it('says plainly when none has been set', async () => {
    // A waiter standing at the tablet needs to know the difference between
    // "wrong" and "nobody has set one yet" — the second is a trip to the
    // console, not a second guess at the password.
    const res = await unlock('anything').expect(201);

    expect(res.body).toEqual({ ok: false, reason: 'NOT_SET' });
  });

  it('can be cleared, and then lets nobody through', async () => {
    await setPassword('ofisiant2026');
    await setPassword(null);

    const res = await unlock('ofisiant2026').expect(201);

    expect(res.body.ok).toBe(false);
    expect(res.body.reason).toBe('NOT_SET');
  });

  it('is never handed back, only whether there is one', async () => {
    // A hash on the wire is a hash on a tablet.
    await setPassword('ofisiant2026');

    const res = await settings();

    expect(res.body.menuPasswordSet).toBe(true);
    expect(JSON.stringify(res.body)).not.toContain('ofisiant2026');
    expect(JSON.stringify(res.body)).not.toContain('$2b$');
    expect(res.body.menuPasswordHash).toBeUndefined();
  });

  it('refuses a password too short to be worth having', async () => {
    await request(server())
      .patch('/settings')
      .set('Authorization', `Bearer ${token}`)
      .send({ menuPassword: '12' })
      .expect(400);
  });

  it('takes a password nobody is authenticated to ask about', async () => {
    // The unlock route has no guard — the tablet has no login. Worth stating
    // out loud, because it is the one place a password is checked without one.
    await setPassword('ofisiant2026');

    await request(server())
      .post('/public/menu/unlock')
      .send({ password: 'ofisiant2026' })
      .expect(201);
  });
});

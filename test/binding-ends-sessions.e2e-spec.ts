import request from 'supertest';
import { readFileSync, writeFileSync } from 'fs';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';
import { boxBindingPath } from '../src/common/box-binding';
import { SyncEngineService } from '../src/modules/sync/sync-engine.service';

/// Binding a box to a cafe ends every session on it.
///
/// Binding replaces everything in the box. A tablet left signed in from
/// before must not carry on as whoever it used to be — on 8 October one did,
/// walking straight into a different restaurant's console without being
/// asked to log in.
describe('a session from a previous binding', () => {
  const fixture = new AppFixture();
  let world: TestWorld;

  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
  });

  /// Pretend the box was bound: write a binding id where the box keeps it.
  const bindTo = (bindingId: string) => {
    let cfg: Record<string, unknown> = {};
    try {
      cfg = JSON.parse(readFileSync(boxBindingPath(), 'utf8'));
    } catch {
      cfg = {};
    }
    writeFileSync(boxBindingPath(), JSON.stringify({ ...cfg, bindingId }), 'utf8');
  };
  const unbind = () => writeFileSync(boxBindingPath(), JSON.stringify({}), 'utf8');

  afterEach(() => unbind());

  const withToken = (token: string) =>
    request(fixture.app.getHttpServer())
      .get('/tables/floor-plan')
      .set('Authorization', `Bearer ${token}`);

  it('is turned away once the box has been bound again', async () => {
    bindTo('binding-one');
    const fromBefore = fixture.tokenFor({ ...world.cashierCtx, bnd: 'binding-one' });
    await withToken(fromBefore).expect(200);

    bindTo('binding-two');

    const res = await withToken(fromBefore).expect(401);
    expect(res.body.message).toContain('sign in');
  });

  it('catches a re-bind to the same cafe, which the user check cannot', async () => {
    // The people come back from the snapshot under the same ids, so every
    // other check passes. This is the only thing that notices.
    bindTo('binding-one');
    const fromBefore = fixture.tokenFor({ ...world.cashierCtx, bnd: 'binding-one' });

    bindTo('binding-two');

    await withToken(fromBefore).expect(401);
  });

  it('lets through a session from the binding the box is actually on', async () => {
    bindTo('binding-two');

    await withToken(fixture.tokenFor({ ...world.cashierCtx, bnd: 'binding-two' })).expect(200);
  });

  it('does not log out a whole cafe at upgrade', async () => {
    // Tokens minted before this existed carry no binding at all. Refusing
    // them would turn an upgrade into an unplanned shift-wide logout, and
    // there is nothing for them to disagree with — the next bind settles it.
    bindTo('binding-two');

    await withToken(fixture.tokenFor(world.cashierCtx)).expect(200);
  });

  it('has nothing to enforce on a box that was never bound', async () => {
    unbind();

    await withToken(fixture.tokenFor({ ...world.cashierCtx, bnd: 'whatever' })).expect(200);
  });

  it('takes the refresh tokens with it, so nothing can renew into the old cafe', async () => {
    // Deliberate, not incidental: an access token lasts fifteen minutes, and
    // without this a tablet would simply mint another one.
    await fixture.prisma.refreshToken.create({
      data: {
        userId: world.cashierCtx.userId,
        tokenHash: 'whatever',
        expiresAt: new Date(Date.now() + 86_400_000),
      },
    });

    await fixture.app.get(SyncEngineService).resetForProvision();

    expect(await fixture.prisma.refreshToken.count()).toBe(0);
  });

  it('takes what was parked for the old branch, too', async () => {
    // Entries set aside for the cafe that just left are meaningless against
    // the one arriving, and retrying them would apply one cafe's rows to
    // another.
    await fixture.prisma.$executeRawUnsafe(
      `INSERT INTO sync_parked
         (entry_id, table_name, row_pk, op, payload, row_version, origin, occurred_at)
       VALUES (1, 'orders', '{"id": "x"}', 'INSERT', '{}'::jsonb, 1, 'remote', now())`,
    );

    await fixture.app.get(SyncEngineService).resetForProvision();

    expect(await fixture.prisma.syncParked.count()).toBe(0);
  });
});

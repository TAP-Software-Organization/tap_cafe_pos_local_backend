import { randomUUID } from 'crypto';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';
import { SyncEngineService } from '../src/modules/sync/sync-engine.service';

/// What this box tells the server about itself.
///
/// Every box that has been stuck so far was found by someone noticing in the
/// cafe: the server could not see a box's apply errors at all. These are the
/// figures that tell a quietly broken box from one that is merely switched
/// off, so each of them has to be the real number and not a hopeful one.
describe('the health report a box sends', () => {
  const fixture = new AppFixture();
  let world: TestWorld;
  let engine: SyncEngineService;

  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    engine = fixture.app.get(SyncEngineService);
  });

  const report = () => engine.healthReport();

  it('says who is reporting, so two boxes of one branch are told apart', async () => {
    expect((await report()).node).toBe((await engine.getStatus()).node);
  });

  it('says which build it is, even when npm did not start it', async () => {
    // systemd runs `node dist/main`: no npm, no npm_package_version. The
    // server shows the courier's pickup amounts only to boxes at 1.1.0+.
    const saved = process.env.npm_package_version;
    delete process.env.npm_package_version;
    try {
      const ours = require('../package.json') as { version: string };
      expect((await report()).appVersion).toBe(ours.version);
      expect(ours.version).toBe(require('../package.json').version);
    } finally {
      if (saved !== undefined) process.env.npm_package_version = saved;
    }
  });

  it('says how far it has read', async () => {
    await engine.patchState({ lastPulledCursor: 112934n });

    expect((await report()).cursor).toBe('112934');
  });

  it('counts what it is still holding', async () => {
    // Seeding the world writes plenty; the point is that the number is the
    // real queue and not zero.
    const r = await report();

    expect(r.pendingOutbox).toBeGreaterThan(0);
    expect(r.pendingOutbox).toBe(await engine.pendingCount());
  });

  it('says how old the backlog is, not only how big', async () => {
    // Three rows held for two days is worse trouble than three hundred held
    // for a minute, and the size alone cannot tell the two apart.
    const r = await report();

    expect(r.oldestPendingAt).not.toBeNull();
    expect(new Date(r.oldestPendingAt!).getTime()).toBeLessThanOrEqual(Date.now());
  });

  it('leaves the backlog_s age empty when there is no backlog', async () => {
    await fixture.prisma.$executeRawUnsafe(`UPDATE sync_outbox SET synced_at = now()`);

    expect((await report()).oldestPendingAt).toBeNull();
  });

  it('counts what it had to set aside', async () => {
    await fixture.prisma.$executeRawUnsafe(
      `INSERT INTO sync_parked
         (entry_id, table_name, row_pk, op, payload, row_version, origin, occurred_at, error_code)
       VALUES (1, 'orders', '{"id": "x"}', 'INSERT', '{}'::jsonb, 1, 'remote', now(), '42703')`,
    );

    expect((await report()).parked).toBe(1);
  });

  it('dates the last error, because an old one is history and not trouble', async () => {
    // The server calls an error inside the last fifteen minutes trouble and
    // an older one history. Without the time it can do neither.
    await engine.patchState({ lastError: '23503 insert or update on deliveries' });

    const r = await report();
    expect(r.lastError).toContain('23503');
    expect(r.lastErrorAt).not.toBeNull();
    expect(Date.now() - new Date(r.lastErrorAt!).getTime()).toBeLessThan(60_000);
  });

  it('clears the time along with the error', async () => {
    await engine.patchState({ lastError: 'something' });
    await engine.patchState({ lastError: null });

    const r = await report();
    expect(r.lastError).toBeNull();
    expect(r.lastErrorAt).toBeNull();
  });

  it('says how far it is migrated, the same answer the pull header gives', async () => {
    const r = await report();

    expect(r.schema).toBe((await engine.latestMigration()) ?? null);
  });
});

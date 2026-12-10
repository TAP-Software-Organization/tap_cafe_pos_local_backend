import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';
import { SyncEngineService } from '../src/modules/sync/sync-engine.service';

/// What this box is called, and why it cannot stay `local`.
///
/// The server hands a box every row of its branch except the ones that box
/// wrote, so it tells boxes apart by the name on the row. Every box shipped so
/// far answered to `local` — which is why a second Mado box never received the
/// first one's orders, and then jammed on a delivery for an order it had never
/// been sent.
///
/// The name lives in the database, not only in the app: the capture trigger
/// reads `sync.node` to stamp what this box authors.
describe('the name this box writes under', () => {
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

  const nodeSetting = async () => {
    const [row] = await fixture.prisma.$queryRawUnsafe<{ node: string | null }[]>(
      `SELECT current_setting('sync.node', true) AS node`,
    );
    return row?.node ?? null;
  };

  const origins = async (table: 'sync_outbox' | 'sync_row_state') => {
    const rows = await fixture.prisma.$queryRawUnsafe<{ origin: string; n: number }[]>(
      `SELECT origin, count(*)::int AS n FROM ${table} GROUP BY origin ORDER BY origin`,
    );
    return Object.fromEntries(rows.map((r) => [r.origin, Number(r.n)]));
  };

  /// The app names itself the moment it starts, so a test that wants to watch
  /// a rename has to put the rows back under the old name first. That is the
  /// real situation anyway: a box upgrading into this has a database full of
  /// rows written under `local`.
  const asIfWrittenBefore = async (name = 'local') => {
    await fixture.prisma.$executeRawUnsafe(`UPDATE sync_outbox SET origin = $1`, name);
    await fixture.prisma.$executeRawUnsafe(`UPDATE sync_row_state SET origin = $1`, name);
    const queued = (await origins('sync_outbox'))[name] ?? 0;
    expect(queued).toBeGreaterThan(0);
    return queued;
  };

  it('takes the queue with it, so nothing stops being sent', async () => {
    // The point of failure if this is got wrong: the push queue finds this
    // box's rows by the name on them, so rows left under the old one become
    // invisible and the server never hears about them. On the box this was
    // written on that would have been 260 rows it had never managed to push.
    const before = await asIfWrittenBefore();

    await engine.adoptNodeIdentity('box-a');

    const after = await origins('sync_outbox');
    expect(after['local']).toBeUndefined();
    expect(after['box-a']).toBe(before);
  });

  it('renames what it already knows, so its own edits still count as its own', async () => {
    // sync_row_state.origin is how apply tells "we have a newer local edit"
    // from "a duplicate of something the peer sent". Left behind, a real
    // collision would be mistaken for an echo and quietly dropped.
    await asIfWrittenBefore();
    const before = (await origins('sync_row_state'))['local'];

    await engine.adoptNodeIdentity('box-a');

    const after = await origins('sync_row_state');
    expect(after['local']).toBeUndefined();
    expect(after['box-a']).toBe(before);
  });

  it('still pushes a row stamped with the old name afterwards', async () => {
    // `ALTER DATABASE` does not reach a connection the pool already holds, so
    // one of them can keep stamping `local` until it is recycled. That row is
    // still this box's and must still go — being invisible to the push loop is
    // how a write disappears for good.
    await engine.adoptNodeIdentity('box-a');
    await fixture.prisma.$executeRawUnsafe(
      `INSERT INTO sync_outbox(table_name, row_pk, op, payload, row_version, origin, occurred_at)
       VALUES ('orders', '{"id": "straggler"}', 'INSERT', '{}'::jsonb, 1, 'local', now())`,
    );

    const queued = await engine.pendingBatch(10_000);

    expect(queued.some((e) => e.rowPk.includes('straggler'))).toBe(true);
    expect(await engine.pendingCount()).toBeGreaterThan(0);
  });

  it('leaves the peer_s rows alone', async () => {
    await fixture.prisma.$executeRawUnsafe(
      `INSERT INTO sync_row_state(table_name, row_pk, row_version, updated_at, origin)
       VALUES ('orders', '{"id": "theirs"}', 1, now(), 'remote')`,
    );

    await engine.adoptNodeIdentity('box-a');

    expect((await origins('sync_row_state'))['remote']).toBe(1);
  });

  it('can be run twice without inventing work', async () => {
    await asIfWrittenBefore();
    await engine.adoptNodeIdentity('box-a');
    const after = await origins('sync_outbox');

    // Same name again: a restart must not churn rows.
    await engine.adoptNodeIdentity('box-a', 'box-a');

    expect(await origins('sync_outbox')).toEqual(after);
  });

  it('writes the name into the database, where the trigger reads it', async () => {
    // Not an app-side label: the capture trigger takes it from the database,
    // so this is the setting a session opened from now on inherits.
    //
    // Put a known value there first. `ALTER DATABASE` is permanent DDL that
    // `reset()` does not undo, so without this the assertion can be satisfied
    // by a leftover from an earlier run — it was, until a mutation that
    // removed the write entirely still came up green.
    const dbNodeName = async () => {
      const [row] = await fixture.prisma.$queryRawUnsafe<{ setting: string | null }[]>(
        `SELECT split_part(c, '=', 2) AS setting
           FROM pg_db_role_setting s
           JOIN pg_database d ON d.oid = s.setdatabase
           CROSS JOIN LATERAL unnest(s.setconfig) AS c
          WHERE d.datname = current_database() AND c LIKE 'sync.node=%'`,
      );
      return row?.setting ?? null;
    };
    await fixture.prisma.$executeRawUnsafe(
      `DO $do$ BEGIN
         EXECUTE format('ALTER DATABASE %I SET sync.node = %L', current_database(), 'not-yet');
       END $do$`,
    );
    expect(await dbNodeName()).toBe('not-yet');

    await engine.adoptNodeIdentity('box-a', 'not-yet');

    expect(await dbNodeName()).toBe('box-a');
  });
});

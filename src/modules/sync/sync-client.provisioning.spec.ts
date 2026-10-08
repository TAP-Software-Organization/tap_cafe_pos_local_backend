import { mkdtempSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { SyncClientService } from './sync-client.service';
import type { SyncConfig } from './sync.config';

/// Whose provisioning record `sync-config.json` is, and who may act on it.
///
/// A box provisioned through the app writes the file and must read it back —
/// that is how a till keeps its branch across restarts. A node in the server
/// role must not: the file names one cafe, and a server that adopted it would
/// hold a till's branch id and sync token while serving the whole estate.
describe('SyncClientService provisioning file', () => {
  /// Records what the client asked it to become, so a test can see the name
  /// that was settled without a database.
  const adopted: { nodeId?: string; previous?: string }[] = [];
  const engine = {
    canReplicate: async () => true,
    bootstrap: async () => undefined,
    latestMigration: async () => '20261003090000_branch_tiktok',
    adoptNodeIdentity: async (nodeId: string, previous: string) => {
      adopted.push({ nodeId, previous });
    },
  } as any;
  const notify = { start: async () => true, on: () => undefined } as any;
  const images = {} as any;

  const configWith = (branchId: string, branchToken: string): string => {
    const dir = mkdtempSync(join(tmpdir(), 'sync-provisioning-'));
    const path = join(dir, 'sync-config.json');
    writeFileSync(path, JSON.stringify({ branchId, branchToken, branchName: 'Mado' }), 'utf8');
    return path;
  };

  const cfgFor = (role: 'client' | 'server'): SyncConfig =>
    ({
      selfNode: role === 'client' ? 'local' : 'remote',
      peerNode: role === 'client' ? 'remote' : 'local',
      role,
      // Off, so onModuleInit stops before dialling anything out.
      enabled: false,
      branchToken: 'from-env',
      batchSize: 200,
      pushIntervalMs: 250,
      longPollSeconds: 2,
      reconnectMs: 500,
      transport: 'http',
      socketCatchUpMs: 30000,
      databaseUrl: 'postgresql://unused',
    }) as unknown as SyncConfig;

  const previous = process.env.SYNC_CONFIG_PATH;
  beforeEach(() => {
    adopted.length = 0;
    delete process.env.SYNC_NODE;
  });
  afterEach(() => {
    if (previous === undefined) delete process.env.SYNC_CONFIG_PATH;
    else process.env.SYNC_CONFIG_PATH = previous;
  });

  /// A box the server can tell apart from the one next to it.
  ///
  /// Every box used to answer to `local`, so the server could not tell two
  /// boxes of one branch apart and never sent either the other's rows. The
  /// name is generated once and written down — invent a new one per restart
  /// and the server sees a brand-new box every reboot.
  describe('the name this box answers to', () => {
    it('gives a box without one a name, and writes it down', async () => {
      const path = configWith('11111111-1111-4111-8111-111111111111', 'from-file');
      process.env.SYNC_CONFIG_PATH = path;
      const cfg = cfgFor('client');

      await new SyncClientService(engine, notify, images, cfg).onModuleInit();

      const onDisk = JSON.parse(readFileSync(path, 'utf8'));
      expect(onDisk.nodeId).toMatch(/^[0-9a-f-]{36}$/);
      expect(cfg.selfNode).toBe(onDisk.nodeId);
      expect(adopted).toEqual([{ nodeId: onDisk.nodeId, previous: 'local' }]);
      // And the branch it was bound to is untouched by the renaming.
      expect(onDisk.branchId).toBe('11111111-1111-4111-8111-111111111111');
    });

    it('keeps the same name across restarts', async () => {
      const path = configWith('11111111-1111-4111-8111-111111111111', 'from-file');
      process.env.SYNC_CONFIG_PATH = path;

      const first = cfgFor('client');
      await new SyncClientService(engine, notify, images, first).onModuleInit();
      const second = cfgFor('client');
      await new SyncClientService(engine, notify, images, second).onModuleInit();

      expect(second.selfNode).toBe(first.selfNode);
    });

    it('keeps its name when the box is bound to another restaurant', async () => {
      // A till moved to another cafe is the same till. Regenerating here would
      // make the server treat it as a box it has never met and re-send the
      // branch from the beginning — and the old name would be left behind on
      // rows nobody will ever ask for again.
      const path = configWith('11111111-1111-4111-8111-111111111111', 'from-file');
      process.env.SYNC_CONFIG_PATH = path;
      const cfg = cfgFor('client');
      const client = new SyncClientService(engine, notify, images, cfg);
      await client.onModuleInit();
      const before = JSON.parse(readFileSync(path, 'utf8')).nodeId;

      client.applyProvisionedConfig({
        branchId: '22222222-2222-4222-8222-222222222222',
        branchToken: 'other-cafe',
        branchName: 'Soltan Berkarar',
      });

      const after = JSON.parse(readFileSync(path, 'utf8'));
      expect(after.nodeId).toBe(before);
      expect(after.branchId).toBe('22222222-2222-4222-8222-222222222222');
    });

    it('lets an operator name it, for two boxes on one machine', async () => {
      process.env.SYNC_CONFIG_PATH = configWith('11111111-1111-4111-8111-111111111111', 'f');
      process.env.SYNC_NODE = 'till-2';
      const cfg = cfgFor('client');

      await new SyncClientService(engine, notify, images, cfg).onModuleInit();

      expect(cfg.selfNode).toBe('till-2');
    });

    it('is not the server_s business', async () => {
      // The server already knows what it is called, and must not take a till's
      // identity off a file that names one cafe.
      process.env.SYNC_CONFIG_PATH = configWith('11111111-1111-4111-8111-111111111111', 'f');
      const cfg = cfgFor('server');

      await new SyncClientService(engine, notify, images, cfg).onModuleInit();

      expect(cfg.selfNode).toBe('remote');
      expect(adopted).toEqual([]);
    });
  });

  it('a box reads its branch and token back off disk', async () => {
    process.env.SYNC_CONFIG_PATH = configWith('11111111-1111-4111-8111-111111111111', 'from-file');
    const cfg = cfgFor('client');

    await new SyncClientService(engine, notify, images, cfg).onModuleInit();

    expect(cfg.branchId).toBe('11111111-1111-4111-8111-111111111111');
    expect(cfg.branchToken).toBe('from-file');
    // Taken at boot, before anything dials out: the remote holds back columns
    // this box has no migration for, and only this snapshot tells it which.
    expect(cfg.schema).toBe('20261003090000_branch_tiktok');
  });

  it('a server ignores a box provisioning file in its working directory', async () => {
    // The whole point: this file speaks for one cafe. A server adopting it
    // would answer for the estate holding a single till's credential — and in
    // the sync e2e proofs it did exactly that, scoping the feed to a branch
    // that had nothing to do with the run.
    process.env.SYNC_CONFIG_PATH = configWith('22222222-2222-4222-8222-222222222222', 'from-file');
    const cfg = cfgFor('server');

    await new SyncClientService(engine, notify, images, cfg).onModuleInit();

    expect(cfg.branchId).toBeUndefined();
    expect(cfg.branchToken).toBe('from-env');
  });

  it('a box with no file keeps what env gave it', async () => {
    process.env.SYNC_CONFIG_PATH = join(tmpdir(), 'sync-config-that-is-not-there.json');
    const cfg = cfgFor('client');

    await new SyncClientService(engine, notify, images, cfg).onModuleInit();

    expect(cfg.branchId).toBeUndefined();
    expect(cfg.branchToken).toBe('from-env');
  });
});

import { mkdtempSync, writeFileSync } from 'fs';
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
  const engine = {
    canReplicate: async () => true,
    bootstrap: async () => undefined,
    latestMigration: async () => '20261003090000_branch_tiktok',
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
  afterEach(() => {
    if (previous === undefined) delete process.env.SYNC_CONFIG_PATH;
    else process.env.SYNC_CONFIG_PATH = previous;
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

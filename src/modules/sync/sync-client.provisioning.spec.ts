import { chmodSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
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
    // Enough for a client that is allowed to start to get as far as dialling.
    getCursor: async () => 0n,
    pendingBatch: async () => [],
    patchState: async () => undefined,
    retryParked: async () => 0,
    setRowFetcher: () => undefined,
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

    it('gets a fresh binding id every time it is bound', async () => {
      // This is what ends the sessions. Binding replaces everything in the
      // box, and every token it has issued carries the binding it was issued
      // under — carry the old id forward and a tablet left signed in goes on
      // working against a cafe that is no longer there.
      const path = configWith('11111111-1111-4111-8111-111111111111', 'from-file');
      process.env.SYNC_CONFIG_PATH = path;
      const client = new SyncClientService(engine, notify, images, cfgFor('client'));

      client.applyProvisionedConfig({
        branchId: '22222222-2222-4222-8222-222222222222',
        branchToken: 'first',
      });
      const first = JSON.parse(readFileSync(path, 'utf8')).bindingId;

      client.applyProvisionedConfig({
        branchId: '22222222-2222-4222-8222-222222222222',
        branchToken: 'second',
      });
      const second = JSON.parse(readFileSync(path, 'utf8')).bindingId;

      expect(first).toMatch(/^[0-9a-f-]{36}$/);
      // The same cafe twice: the people come back under the same ids and
      // every other check passes, so this is the only thing that notices.
      expect(second).not.toBe(first);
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

  /// A box whose binding the server refused must stop speaking for the branch
  /// it still holds.
  ///
  /// On 8 October one in exactly this state — refused binding, database
  /// re-seeded under it — pushed demo rows over a real cafe's tenant and
  /// branch. The token is kept: it is the only record of which branch this
  /// was. A refused password never reaches this; see provisioning.service.spec.
  describe('a box told it is not the box it thinks it is', () => {
    it('stops syncing, and says why', async () => {
      const path = configWith('11111111-1111-4111-8111-111111111111', 'from-file');
      process.env.SYNC_CONFIG_PATH = path;
      const client = new SyncClientService(engine, notify, images, cfgFor('client'));

      await client.suspendAfterRefusedBinding('400: not your branch');

      expect(client.suspendedReason()).toBe('400: not your branch');
    });

    it('keeps the branch and the token, so a retry can still work', async () => {
      const path = configWith('11111111-1111-4111-8111-111111111111', 'from-file');
      process.env.SYNC_CONFIG_PATH = path;
      const client = new SyncClientService(engine, notify, images, cfgFor('client'));

      await client.suspendAfterRefusedBinding('401: invalid sync token');

      const onDisk = JSON.parse(readFileSync(path, 'utf8'));
      expect(onDisk.branchId).toBe('11111111-1111-4111-8111-111111111111');
      expect(onDisk.branchToken).toBe('from-file');
    });

    it('stays stopped across a restart', async () => {
      // A suspension a restart undoes is not a suspension: the box would come
      // back up and carry on pushing, which is the whole failure.
      const path = configWith('11111111-1111-4111-8111-111111111111', 'from-file');
      process.env.SYNC_CONFIG_PATH = path;
      await new SyncClientService(engine, notify, images, cfgFor('client'))
        .suspendAfterRefusedBinding('400: not your branch');

      const afterRestart = new SyncClientService(engine, notify, images, cfgFor('client'));
      await afterRestart.onModuleInit();

      expect(afterRestart.suspendedReason()).toBe('400: not your branch');
    });

    /// `start()` says what it decided, which is the only way to watch this
    /// without letting it run: a client that really dials keeps loops going
    /// against an unreachable peer and the suite never finishes.
    const whatStartDoes = () =>
      new SyncClientService(engine, notify, images, {
        ...cfgFor('client'),
        // Syncing on, but with nowhere to dial: the suspension must be what
        // stops it, and the next gate is what proves it would otherwise go on.
        enabled: true,
      } as SyncConfig).start();

    it('refuses to start syncing at all', async () => {
      // The flag is not the point; this is. A suspended box that still dialled
      // out would go on pushing as the branch it used to be, which is the
      // whole failure.
      const path = configWith('11111111-1111-4111-8111-111111111111', 'from-file');
      process.env.SYNC_CONFIG_PATH = path;
      await new SyncClientService(engine, notify, images, cfgFor('client'))
        .suspendAfterRefusedBinding('400: not your branch');

      await expect(whatStartDoes()).resolves.toBe('suspended');
    });

    it('can be told to go past the stop, for a token the server just accepted', async () => {
      const path = configWith('11111111-1111-4111-8111-111111111111', 'from-file');
      process.env.SYNC_CONFIG_PATH = path;
      await new SyncClientService(engine, notify, images, cfgFor('client'))
        .suspendAfterRefusedBinding('401: Invalid phone or password');

      const client = new SyncClientService(engine, notify, images, {
        ...cfgFor('client'),
        enabled: true,
      } as SyncConfig);

      await expect(client.start({ evenIfSuspended: true })).resolves.toBe('unconfigured');
    });

    it('is the reason it stopped, and not some other one', async () => {
      // Without a suspension the same client gets as far as the next gate.
      // Asserting that distinguishes the suspension from a box that was never
      // going to start anyway — which is what the test above would otherwise
      // be measuring.
      process.env.SYNC_CONFIG_PATH = configWith('11111111-1111-4111-8111-111111111111', 'f');

      await expect(whatStartDoes()).resolves.toBe('unconfigured');
    });

    it('is lifted by a binding that works', async () => {
      const path = configWith('11111111-1111-4111-8111-111111111111', 'from-file');
      process.env.SYNC_CONFIG_PATH = path;
      const client = new SyncClientService(engine, notify, images, cfgFor('client'));
      await client.suspendAfterRefusedBinding('401: invalid sync token');

      client.applyProvisionedConfig({
        branchId: '22222222-2222-4222-8222-222222222222',
        branchToken: 'new-one',
        branchName: 'Soltan Berkarar',
      });

      expect(client.suspendedReason()).toBeNull();
      expect(JSON.parse(readFileSync(path, 'utf8')).suspended).toBeUndefined();
    });

    it('is not something a box with no binding can be', async () => {
      // Nothing on disk to suspend, and nothing it could wrongly push.
      process.env.SYNC_CONFIG_PATH = join(tmpdir(), 'sync-config.no-such-box.json');
      const client = new SyncClientService(engine, notify, images, cfgFor('client'));

      await client.suspendAfterRefusedBinding('400: nope');

      expect(client.suspendedReason()).toBeNull();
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

  /// A power cut can land at any moment, and this file is the only thing that
  /// says which cafe this box serves.
  describe('writing the record', () => {
    const bindAgain = (client: SyncClientService) =>
      client.applyProvisionedConfig({
        branchId: '22222222-2222-4222-8222-222222222222',
        branchToken: 'new-one',
      });

    afterEach(() => jest.restoreAllMocks());

    it('leaves the old record whole if the write dies part way', () => {
      const path = configWith('11111111-1111-4111-8111-111111111111', 'from-file');
      process.env.SYNC_CONFIG_PATH = path;
      const before = readFileSync(path, 'utf8');
      // The module itself: a namespace import is a read-only copy of it.
      jest.spyOn(jest.requireActual('fs'), 'renameSync').mockImplementation(() => {
        throw new Error('power cut');
      });

      expect(() => bindAgain(new SyncClientService(engine, notify, images, cfgFor('client')))).toThrow();

      expect(readFileSync(path, 'utf8')).toBe(before);
    });

    it('writes all of it even when the disk takes it in pieces', () => {
      // A full disk can accept part of a write. Renaming that over the record
      // would leave a box that reads as never bound.
      const path = configWith('11111111-1111-4111-8111-111111111111', 'from-file');
      process.env.SYNC_CONFIG_PATH = path;
      const real = jest.requireActual('fs');
      const writeSync = real.writeSync;
      jest.spyOn(real, 'writeSync').mockImplementation((fd: any, data: any) =>
        writeSync(fd, String(data).slice(0, 10)),
      );

      bindAgain(new SyncClientService(engine, notify, images, cfgFor('client')));

      expect(JSON.parse(readFileSync(path, 'utf8')).branchToken).toBe('new-one');
    });

    it('flushes the directory after the rename, or a power cut can undo it', () => {
      const path = configWith('11111111-1111-4111-8111-111111111111', 'from-file');
      process.env.SYNC_CONFIG_PATH = path;
      const real = jest.requireActual('fs');
      const open = jest.spyOn(real, 'openSync');
      const rename = jest.spyOn(real, 'renameSync');

      bindAgain(new SyncClientService(engine, notify, images, cfgFor('client')));

      const dirOpen = open.mock.calls.findIndex(([p]) => p === dirname(path));
      expect(dirOpen).toBeGreaterThanOrEqual(0);
      expect(open.mock.invocationCallOrder[dirOpen]).toBeGreaterThan(rename.mock.invocationCallOrder[0]);
    });

    it('does not call the write failed if the directory will not flush', () => {
      const path = configWith('11111111-1111-4111-8111-111111111111', 'from-file');
      process.env.SYNC_CONFIG_PATH = path;
      const real = jest.requireActual('fs');
      const openSync = real.openSync;
      jest.spyOn(real, 'openSync').mockImplementation((p: any, ...rest: any[]) => {
        if (p === dirname(path)) throw Object.assign(new Error('nope'), { code: 'EINVAL' });
        return openSync(p, ...rest);
      });

      bindAgain(new SyncClientService(engine, notify, images, cfgFor('client')));

      expect(JSON.parse(readFileSync(path, 'utf8')).branchToken).toBe('new-one');
    });

    it('is readable by the box alone, because it holds the sync token', () => {
      const path = configWith('11111111-1111-4111-8111-111111111111', 'from-file');
      process.env.SYNC_CONFIG_PATH = path;
      chmodSync(path, 0o644);

      bindAgain(new SyncClientService(engine, notify, images, cfgFor('client')));

      expect(statSync(path).mode & 0o777).toBe(0o600);
    });

    it('does not inherit a loose mode from a temp file a crash left behind', () => {
      const path = configWith('11111111-1111-4111-8111-111111111111', 'from-file');
      process.env.SYNC_CONFIG_PATH = path;
      const leftover = `${path}.${process.pid}.tmp`;
      writeFileSync(leftover, 'half', { mode: 0o644 });

      bindAgain(new SyncClientService(engine, notify, images, cfgFor('client')));

      expect(statSync(path).mode & 0o777).toBe(0o600);
    });

    it('fixes a file an older build left open, as soon as the box starts', async () => {
      const path = configWith('11111111-1111-4111-8111-111111111111', 'from-file');
      process.env.SYNC_CONFIG_PATH = path;
      // With its name already on it, so start-up has no reason to rewrite the
      // file, which would tighten it by accident.
      const record = JSON.parse(readFileSync(path, 'utf8'));
      writeFileSync(path, JSON.stringify({ ...record, nodeId: 'till-1' }), 'utf8');
      chmodSync(path, 0o644);

      await new SyncClientService(engine, notify, images, cfgFor('client')).onModuleInit();

      expect(statSync(path).mode & 0o777).toBe(0o600);
    });

    it('starts anyway if the file cannot be changed', async () => {
      process.env.SYNC_CONFIG_PATH = configWith('11111111-1111-4111-8111-111111111111', 'f');
      jest.spyOn(jest.requireActual('fs'), 'chmodSync').mockImplementation(() => {
        throw Object.assign(new Error('not yours'), { code: 'EPERM' });
      });
      const cfg = cfgFor('client');

      await new SyncClientService(engine, notify, images, cfg).onModuleInit();

      expect(cfg.branchToken).toBe('f');
    });
  });

  it('lifting a suspension takes the flag and nothing else', async () => {
    const path = configWith('11111111-1111-4111-8111-111111111111', 'from-file');
    process.env.SYNC_CONFIG_PATH = path;
    const client = new SyncClientService(engine, notify, images, cfgFor('client'));
    await client.suspendAfterRefusedBinding('401: Invalid phone or password');

    client.liftSuspension();

    expect(client.suspendedReason()).toBeNull();
    const onDisk = JSON.parse(readFileSync(path, 'utf8'));
    expect(onDisk.branchToken).toBe('from-file');
    expect(onDisk.suspended).toBeUndefined();
  });
});

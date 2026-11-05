import request from 'supertest';
import { chmodSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { AppFixture } from './app-fixture';
import { TestWorld, buildWorld } from './seed-fixture';
import { ProvisioningService } from '../src/modules/sync/provisioning.service';
import { SyncClientService } from '../src/modules/sync/sync-client.service';
import { SYNC_CONFIG } from '../src/modules/sync/sync.config';
import type { SyncConfig } from '../src/modules/sync/sync.config';

/// Who may bind this box, over HTTP with the real guards.
///
/// `/setup/provision` was open to anyone on the cafe wifi. The server is
/// played by a stub on `fetch`: everything in the box is real, and a request
/// that gets as far as the cloud shows up in `cloudCalls`.
describe('binding a box', () => {
  const fixture = new AppFixture();
  const realFetch = global.fetch;
  const configPath = join(tmpdir(), `sync-config.setup-${process.pid}.json`);
  const previous = { path: process.env.SYNC_CONFIG_PATH, url: process.env.REMOTE_SYNC_URL };
  const owner = { username: '+99365000000', password: 'owner-password' };

  let world: TestWorld;
  let cfg: SyncConfig;
  let cloudCalls: string[];

  const provision = () => request(fixture.app.getHttpServer()).post('/setup/provision').send(owner);
  const bound = () =>
    writeFileSync(configPath, JSON.stringify({ branchId: world.branchId, branchToken: 'in-force' }));

  /// The bind is refused as a wrong password, and the token still works: what
  /// a guest typing nonsense at a healthy box looks like from the server.
  const cloudRefusesPassword = () => {
    global.fetch = jest.fn(async (url: string) => {
      cloudCalls.push(url);
      return url.includes('/auth/branch/provision')
        ? new Response(JSON.stringify({ message: 'Invalid credentials' }), { status: 401 })
        : new Response(JSON.stringify({ entry: null }), { status: 200 });
    }) as unknown as typeof fetch;
  };

  /// The password is right and the owner has to pick a branch. Stops short of
  /// the wipe, which is covered elsewhere, and proves the door is open.
  const cloudAcceptsPassword = () => {
    global.fetch = jest.fn(async (url: string) => {
      cloudCalls.push(url);
      return new Response(JSON.stringify({ choices: [{ id: 'b', name: 'Mado' }] }), { status: 200 });
    }) as unknown as typeof fetch;
  };

  beforeAll(async () => {
    process.env.SYNC_CONFIG_PATH = configPath;
    process.env.REMOTE_SYNC_URL = 'https://cloud.test/api';
    await fixture.start();
    cfg = fixture.app.get(SYNC_CONFIG);
  });
  afterAll(async () => {
    await fixture.stop();
    if (previous.path === undefined) delete process.env.SYNC_CONFIG_PATH;
    else process.env.SYNC_CONFIG_PATH = previous.path;
    if (previous.url === undefined) delete process.env.REMOTE_SYNC_URL;
    else process.env.REMOTE_SYNC_URL = previous.url;
  });

  beforeEach(async () => {
    await fixture.reset();
    world = await buildWorld(fixture.prisma);
    cloudCalls = [];
    rmSync(configPath, { force: true });
    delete cfg.branchId;
    delete cfg.branchToken;
    // A fresh count for every test: the limit has its own spec, and five
    // requests across this file must not trip it.
    (fixture.app.get(ProvisioningService) as any).bindAttempts = [];
    jest.restoreAllMocks();
  });
  afterEach(() => {
    global.fetch = realFetch;
  });

  describe('a box that has never been bound', () => {
    it('takes the owner login with no token, because it has no staff to give one', async () => {
      await fixture.reset();
      cloudAcceptsPassword();

      const res = await provision().expect(201);

      expect(res.body.needsBranch).toBe(true);
    });

    it('is still a first bind if a seed left staff on it', async () => {
      // `npm run seed` then bind is a real install. The app shows no login in
      // front of an unbound box, so asking for a token here would strand it.
      cloudAcceptsPassword();

      await provision().expect(201);
    });

    it('is not made bound by a record holding only its node id', async () => {
      writeFileSync(configPath, JSON.stringify({ nodeId: 'till-1' }));
      cloudAcceptsPassword();

      await provision().expect(201);
    });

    it('answers a wrong password with the 401 the app reads as one', async () => {
      cloudRefusesPassword();

      await provision().expect(401);
    });
  });

  describe('a box that is bound', () => {
    beforeEach(() => {
      bound();
      cloudAcceptsPassword();
    });

    it('turns away a request with no token, before the password goes anywhere', async () => {
      await provision().expect(403);

      expect(cloudCalls).toEqual([]);
    });

    it('tells a released app what happened, in a form it can show', async () => {
      // The app shows `message` for anything but a 401, which it reads as a
      // wrong password. An owner told that would retype the right one forever.
      const res = await provision().expect(403);

      expect(res.body.message).toContain('уже привязана');
      // Promising a fix the till may not have yet would send people looking.
      expect(res.body.message).toContain('владельцу');
    });

    it('refuses a token that does not verify', async () => {
      await provision().set('Authorization', 'Bearer nonsense').expect(401);

      expect(cloudCalls).toEqual([]);
    });

    it('refuses staff without settings.manage', async () => {
      const token = fixture.tokenFor(world.kitchenCtx);

      await provision().set('Authorization', `Bearer ${token}`).expect(403);

      expect(cloudCalls).toEqual([]);
    });

    it('lets someone with settings.manage through', async () => {
      // The fixture's cashier role carries it; the kitchen role above does not.
      const token = fixture.tokenFor(world.cashierCtx);

      const res = await provision().set('Authorization', `Bearer ${token}`).expect(201);

      expect(res.body.needsBranch).toBe(true);
    });

    it('still answers /setup/status with no token, which the app asks before login', async () => {
      const res = await request(fixture.app.getHttpServer()).get('/setup/status').expect(200);

      expect(res.body.provisioned).toBe(true);
    });
  });

  describe('what else counts as bound', () => {
    beforeEach(() => cloudAcceptsPassword());

    it('a till with its branch in the environment, and no record at all', async () => {
      cfg.branchId = world.branchId;

      await provision().expect(403);
    });

    it('a till with only a token in the environment', async () => {
      cfg.branchToken = 'from-env';

      await provision().expect(403);
    });

    it('a record the box has no permission to read, which may be perfectly good', async () => {
      writeFileSync(configPath, JSON.stringify({ branchId: world.branchId }));
      chmodSync(configPath, 0o000);

      await provision().expect(403);
    });
  });

  describe('a till whose record a power cut left empty or half written', () => {
    // It has staff, but it no longer knows its branch, so nobody can log in.
    // The app sends it to the setup screen, and that has to be a way out.
    for (const [what, contents] of [
      ['empty', ''],
      ['half written', '{"branchId":"half-writ'],
      ['the word null', 'null'],
    ]) {
      it(`binds again from the setup screen with no token: ${what}`, async () => {
        writeFileSync(configPath, contents);
        cloudAcceptsPassword();

        const status = await request(fixture.app.getHttpServer()).get('/setup/status').expect(200);
        expect(status.body.provisioned).toBe(false);

        const res = await provision().expect(201);
        expect(res.body.needsBranch).toBe(true);
      });
    }

    it('still answers to the password, which is what stands in the way now', async () => {
      writeFileSync(configPath, '');
      cloudRefusesPassword();

      await provision().expect(401);
    });
  });

  describe('a box that has been stopped', () => {
    const stopped = () =>
      writeFileSync(
        configPath,
        JSON.stringify({ branchId: world.branchId, branchToken: 'revoked', suspended: '401: invalid sync token' }),
      );

    it('can be bound again with no token, which is the way out of being stopped', async () => {
      stopped();
      cloudAcceptsPassword();

      const res = await provision().expect(201);

      expect(res.body.needsBranch).toBe(true);
    });

    it('still needs the owner password', async () => {
      stopped();
      cloudRefusesPassword();

      await provision().expect(401);
    });

    it('a box a mistyped password stopped on v1.0.0 comes back, and is closed again', async () => {
      // The whole journey on a real record: the stop on disk is the one v1.0.0
      // wrote, the server still accepts the token, and once the box has lifted
      // it the route is back behind the login.
      writeFileSync(
        configPath,
        JSON.stringify({
          branchId: world.branchId,
          branchToken: 'in-force',
          suspended: '401: Invalid phone or password',
        }),
      );
      cfg.branchToken = 'in-force';
      const client = fixture.app.get(SyncClientService);
      const start = jest.spyOn(client, 'start').mockResolvedValue('started');
      cloudRefusesPassword();

      const boxes = fixture.app.get(ProvisioningService);
      boxes.onApplicationBootstrap();
      await new Promise((r) => setTimeout(r, 50));

      expect(client.suspendedReason()).toBeNull();
      expect(start).toHaveBeenCalled();
      await provision().expect(403);
    });
  });

  it('lets a bound box with nobody left on it be bound again', async () => {
    // A re-bind wiped the box and the snapshot then failed to load. The old
    // binding is still on disk and no one can sign in, so a token cannot be
    // had: without this the box would need someone at a shell.
    bound();
    await fixture.reset();
    cloudAcceptsPassword();

    await provision().expect(201);
  });

  it('a wrong password from someone allowed to try leaves a healthy box syncing', async () => {
    bound();
    cloudRefusesPassword();
    const token = fixture.tokenFor(world.cashierCtx);

    await provision().set('Authorization', `Bearer ${token}`).expect(401);

    expect(fixture.app.get(SyncClientService).suspendedReason()).toBeNull();
  });
});

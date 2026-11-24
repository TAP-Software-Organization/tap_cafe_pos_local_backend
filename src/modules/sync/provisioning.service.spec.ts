import { createServer } from 'http';
import type { RequestListener } from 'http';
import type { AddressInfo } from 'net';
import { ProvisioningService } from './provisioning.service';
import type { SyncConfig } from './sync.config';

/// Only `status()` reads the database, and only to count the staff who could
/// sign in — which is what decides whether a handover still needs one.
const prismaStub = (staff = 1) =>
  ({ user: { count: jest.fn(async () => staff) } }) as any;

/// What a refused bind does to a box that is working.
///
/// `/auth/branch/provision` answers for the owner's password and never sees
/// the box's sync token, so nothing it says is about the binding. These tests
/// play the server: `bind` is what that route answers, `token` is what the
/// box's own token gets.
describe('ProvisioningService, when a bind is refused', () => {
  const realFetch = global.fetch;
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const wrongPassword = () => json(401, { message: 'Invalid credentials' });
  const tokenAlive = () => json(200, { entry: null });

  let client: {
    suspendAfterRefusedBinding: jest.Mock;
    stop: jest.Mock;
    suspendedReason: jest.Mock;
    liftSuspension: jest.Mock;
    start: jest.Mock;
  };
  let urls: string[];

  /// A service against a scripted server. Each answer can be a function, so a
  /// test can make a request throw the way a dropped link does.
  const serviceWith = (
    bind: () => Response,
    token: () => Response = tokenAlive,
    cfg: Partial<SyncConfig> = { branchToken: 'in-force', branchId: 'branch-1' },
  ) => {
    global.fetch = jest.fn(async (url: string) => {
      urls.push(url);
      return url.includes('/auth/branch/provision') ? bind() : token();
    }) as unknown as typeof fetch;
    return new ProvisioningService(client as any, {} as any, {} as any, prismaStub(), {
      remoteUrl: 'https://cloud.test/api',
      ...cfg,
    } as SyncConfig);
  };

  const attempt = { username: '+99365000000', password: 'wrong-one' };

  beforeEach(() => {
    urls = [];
    client = {
      suspendAfterRefusedBinding: jest.fn(),
      stop: jest.fn(),
      suspendedReason: jest.fn().mockReturnValue(null),
      liftSuspension: jest.fn(),
      start: jest.fn().mockResolvedValue('started'),
    };
  });
  afterEach(() => {
    global.fetch = realFetch;
  });

  it('keeps a working box syncing after a wrong password', async () => {
    const service = serviceWith(wrongPassword);

    await expect(service.provision(attempt)).rejects.toMatchObject({ status: 401 });

    expect(client.suspendAfterRefusedBinding).not.toHaveBeenCalled();
    expect(client.stop).not.toHaveBeenCalled();
  });

  it('keeps it syncing when the server fails for its own reasons', async () => {
    // A status filter on the bind answer alone would stop the box here: a
    // 502 from the proxy is a refusal too, by that reading.
    const service = serviceWith(() => json(502, { message: 'Bad gateway' }));

    await expect(service.provision(attempt)).rejects.toMatchObject({ status: 502 });

    expect(client.suspendAfterRefusedBinding).not.toHaveBeenCalled();
  });

  it('keeps it syncing when the check itself cannot get through', async () => {
    const service = serviceWith(wrongPassword, () => {
      throw new Error('socket hang up');
    });

    await expect(service.provision(attempt)).rejects.toMatchObject({ status: 401 });

    expect(client.suspendAfterRefusedBinding).not.toHaveBeenCalled();
  });

  it('checks the token by asking with it, on the sync surface', async () => {
    const service = serviceWith(wrongPassword);

    await expect(service.provision(attempt)).rejects.toBeDefined();

    expect(urls[1]).toBe('https://cloud.test/api/sync/rows?table=branches&id=branch-1');
    const [, init] = (global.fetch as jest.Mock).mock.calls[1];
    expect(init.headers.Authorization).toBe('Bearer in-force');
  });

  it('stops a box whose token has been revoked', async () => {
    const service = serviceWith(wrongPassword, () => json(401, { message: 'invalid sync token' }));

    await expect(service.provision(attempt)).rejects.toMatchObject({ status: 401 });

    expect(client.suspendAfterRefusedBinding).toHaveBeenCalledWith('401: invalid sync token');
  });

  it('stops a box another one has replaced, which is one box per branch', async () => {
    const service = serviceWith(wrongPassword, () =>
      json(410, { code: 'REPLACED', message: 'Another device was set up for this branch.' }),
    );

    await expect(service.provision(attempt)).rejects.toMatchObject({ status: 401 });

    expect(client.suspendAfterRefusedBinding).toHaveBeenCalledWith(
      '410: Another device was set up for this branch.',
    );
  });

  it('has nothing to check on a box that holds no token', async () => {
    // A first bind with a mistyped password: no binding, nothing in force.
    const service = serviceWith(wrongPassword, undefined, {});

    await expect(service.provision(attempt)).rejects.toMatchObject({ status: 401 });

    expect(urls).toHaveLength(1);
    expect(client.suspendAfterRefusedBinding).not.toHaveBeenCalled();
  });

  /// The box is one caller however many addresses the wifi hands out, so the
  /// limit belongs to the box. Nothing here varies by caller: there is no
  /// request in sight at this level, which is the point.
  describe('how many passwords one box may try', () => {
    const tryFive = async (service: ProvisioningService) => {
      for (let i = 0; i < 5; i++) {
        await expect(service.provision(attempt)).rejects.toMatchObject({ status: 401 });
      }
    };
    const bindCalls = () => urls.filter((u) => u.includes('/auth/branch/provision')).length;

    afterEach(() => {
      jest.useRealTimers();
      jest.restoreAllMocks();
    });

    it('stops at five, without asking the server a sixth time', async () => {
      const service = serviceWith(wrongPassword, undefined, {});
      await tryFive(service);

      const refused = await service.provision(attempt).catch((e) => e);

      expect(refused.status).toBe(429);
      expect(refused.message).toContain('15 минут');
      expect(bindCalls()).toBe(5);
    });

    it('does not lose count when the box clock is put right', async () => {
      // Box clocks have been hours off. Moving one forward must not read as
      // the window having passed.
      const service = serviceWith(wrongPassword, undefined, {});
      await tryFive(service);

      jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 6 * 3600 * 1000);

      await expect(service.provision(attempt)).rejects.toMatchObject({ status: 429 });
    });

    it('lets the owner try again once the window has passed', async () => {
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
      const service = serviceWith(wrongPassword, undefined, {});
      await tryFive(service);

      jest.advanceTimersByTime(15 * 60 * 1000 + 1);

      await expect(service.provision(attempt)).rejects.toMatchObject({ status: 401 });
    });

    it('does not count a link that dropped', async () => {
      // Cafe LTE drops. Five of those must not lock the owner out of a box
      // nobody has guessed at.
      const service = serviceWith(() => {
        throw new Error('ECONNRESET');
      }, undefined, {});
      for (let i = 0; i < 8; i++) {
        await expect(service.provision(attempt)).rejects.toMatchObject({ status: 502 });
      }
    });

    it('does not count a password the server accepted', async () => {
      // The first pass of an owner with several branches, then the second
      // once they pick: right password both times, so no guess at all.
      const service = serviceWith(() => json(200, { choices: [{ id: 'b', name: 'Mado' }] }), undefined, {});
      for (let i = 0; i < 8; i++) {
        await expect(service.provision(attempt)).resolves.toMatchObject({ needsBranch: true });
      }
    });
  });

  it('does not wait forever on the server', async () => {
    const service = serviceWith(() => json(200, { choices: [] }), undefined, {});

    await service.provision(attempt);

    const [, init] = (global.fetch as jest.Mock).mock.calls[0];
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  /// A bind takes minutes and ends by writing a token; a second one running
  /// beside it can write an older token last, or check one just replaced.
  describe('two binds at once', () => {
    /// A server holding the first request open until the test lets it go.
    const heldBind = () => {
      let release: (r: Response) => void = () => undefined;
      const held = new Promise<Response>((r) => (release = r));
      global.fetch = jest.fn((url: string) => {
        urls.push(url);
        return url.includes('/auth/branch/provision') ? held : Promise.resolve(tokenAlive());
      }) as unknown as typeof fetch;
      return release;
    };
    const service = () =>
      new ProvisioningService(client as any, {} as any, {} as any, prismaStub(), {
        remoteUrl: 'https://cloud.test/api',
        branchToken: 'in-force',
      } as SyncConfig);

    it('turns the second away before it reaches the server', async () => {
      const release = heldBind();
      const box = service();
      const first = box.provision(attempt);

      await expect(box.provision(attempt)).rejects.toMatchObject({ status: 409 });

      release(wrongPassword());
      await expect(first).rejects.toMatchObject({ status: 401 });
      expect(urls.filter((u) => u.includes('/auth/branch/provision'))).toHaveLength(1);
    });

    it('does not check the old token under a bind in progress', async () => {
      const release = heldBind();
      const box = service();
      const first = box.provision(attempt);

      await box.provision(attempt).catch(() => undefined);

      expect(urls.some((u) => u.includes('/sync/rows'))).toBe(false);
      expect(client.suspendAfterRefusedBinding).not.toHaveBeenCalled();
      release(json(200, { choices: [] }));
      await first;
    });

    it('does not use up an attempt, because it tried no password', async () => {
      const release = heldBind();
      const box = service();
      const first = box.provision(attempt);
      for (let i = 0; i < 20; i++) await box.provision(attempt).catch(() => undefined);
      release(json(200, { choices: [] }));
      await first;

      global.fetch = jest.fn(async () => wrongPassword()) as unknown as typeof fetch;
      await expect(box.provision(attempt)).rejects.toMatchObject({ status: 401 });
    });

    it('frees the box when a bind fails', async () => {
      const box = serviceWith(() => {
        throw new Error('ECONNRESET');
      });

      await expect(box.provision(attempt)).rejects.toMatchObject({ status: 502 });
      await expect(box.provision(attempt)).rejects.toMatchObject({ status: 502 });
    });
  });

  /// A permanent stop must rest on the gateway's own words. Everything here is
  /// an answer that looks like a refusal and is not one.
  describe('what does not count as a refused token', () => {
    const refusedBind = wrongPassword;

    it.each([
      ['a bare 401 with no body', () => new Response('', { status: 401 })],
      ['a 401 from something other than the sync check', () => json(401, { message: 'Unauthorized' })],
      ['a 410 that is not the box being replaced', () => json(410, { message: 'Gone' })],
      ['a redirect', () => new Response(null, { status: 301, headers: { location: 'https://new.test/' } })],
      ['a 429', () => json(429, { message: 'Too Many Requests' })],
    ])('%s', async (_what, token) => {
      const service = serviceWith(refusedBind, token);

      await expect(service.provision(attempt)).rejects.toMatchObject({ status: 401 });

      expect(client.suspendAfterRefusedBinding).not.toHaveBeenCalled();
    });

    it('a single 401 that does not repeat', async () => {
      const answers = [json(401, { message: 'invalid sync token' }), tokenAlive()];
      const service = serviceWith(refusedBind, () => answers.shift()!);

      await expect(service.provision(attempt)).rejects.toMatchObject({ status: 401 });

      expect(client.suspendAfterRefusedBinding).not.toHaveBeenCalled();
    });

    it('a 401 from behind a redirect to another host, against real sockets', async () => {
      // The live case: pos.shuglabilim.com sending boxes to its new name.
      // `fetch` drops Authorization across hosts, so the real gateway refuses
      // a healthy token. Two local servers, because a stub cannot show that.
      global.fetch = realFetch;
      const gateway = await serveOn((_req, res) => {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ message: 'invalid sync token', error: 'Unauthorized', statusCode: 401 }));
      });
      const oldHost = await serveOn((req, res) => {
        if (req.url?.startsWith('/auth/')) {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ message: 'Invalid credentials' }));
          return;
        }
        res.writeHead(301, { location: `${gateway.url}${req.url}` });
        res.end();
      });
      try {
        const service = new ProvisioningService(client as any, {} as any, {} as any, prismaStub(), {
          remoteUrl: oldHost.url,
          branchToken: 'in-force',
        } as SyncConfig);

        await expect(service.provision(attempt)).rejects.toMatchObject({ status: 401 });

        expect(client.suspendAfterRefusedBinding).not.toHaveBeenCalled();
      } finally {
        await gateway.close();
        await oldHost.close();
      }
    });
  });

  /// What boxes stopped by v1.0.0 wake up to. There a retyped password undid a
  /// mistyped one; here the retype meets a guard, so this is their way back.
  describe('a box that starts up stopped', () => {
    const fiveMinutes = 5 * 60 * 1000;
    const stoppedBox = (token: () => Response, cfg: Partial<SyncConfig> = {}) => {
      client.suspendedReason.mockReturnValue('401: Invalid phone or password');
      global.fetch = jest.fn(async (url: string) => {
        urls.push(url);
        return token();
      }) as unknown as typeof fetch;
      return new ProvisioningService(client as any, {} as any, {} as any, prismaStub(), {
        role: 'client',
        enabled: true,
        remoteUrl: 'https://cloud.test/api',
        branchToken: 'in-force',
        branchId: 'branch-1',
        ...cfg,
      } as SyncConfig);
    };
    /// Lets the detached check run to its end.
    const settle = () => new Promise((r) => setImmediate(r));

    let box: ProvisioningService | undefined;
    afterEach(() => {
      box?.onModuleDestroy();
      box = undefined;
      jest.useRealTimers();
    });

    it('lifts the stop and syncs again if the server still accepts its token', async () => {
      box = stoppedBox(tokenAlive);

      box.onApplicationBootstrap();
      await settle();

      expect(client.liftSuspension).toHaveBeenCalled();
      expect(client.start).toHaveBeenCalled();
    });

    it('stays stopped if the token really was revoked', async () => {
      box = stoppedBox(() => json(401, { message: 'invalid sync token' }));

      box.onApplicationBootstrap();
      await settle();

      expect(client.liftSuspension).not.toHaveBeenCalled();
      expect(client.start).not.toHaveBeenCalled();
    });

    it('stays stopped if another box took the branch', async () => {
      box = stoppedBox(() => json(410, { code: 'REPLACED', message: 'Another device' }));

      box.onApplicationBootstrap();
      await settle();

      expect(client.liftSuspension).not.toHaveBeenCalled();
    });

    it('asks again later when it started with no link', async () => {
      // A one-shot check would leave a box that booted offline stopped until
      // somebody reboots it, which is the site visit this exists to avoid.
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
      let online = false;
      box = stoppedBox(() => {
        if (!online) throw new Error('ENETUNREACH');
        return tokenAlive();
      });

      box.onApplicationBootstrap();
      await settle();
      expect(client.liftSuspension).not.toHaveBeenCalled();

      online = true;
      await jest.advanceTimersByTimeAsync(fiveMinutes);
      await settle();

      expect(client.liftSuspension).toHaveBeenCalled();
    });

    it('does not take a 502 as the token being fine', async () => {
      box = stoppedBox(() => json(502, { message: 'Bad gateway' }));

      box.onApplicationBootstrap();
      await settle();

      expect(client.liftSuspension).not.toHaveBeenCalled();
    });

    it.each([
      ['a proxy 404 page', () => new Response('<html>not found</html>', { status: 404 })],
      ['a JSON 404 that is not this route', () => json(404, { message: 'Cannot GET /x' })],
      ['a proxy 400 page', () => new Response('<html>bad</html>', { status: 400 })],
      ['a 400 about something else', () => json(400, { message: 'Bad Request' })],
      ['a 200 stub page', () => new Response('<html>ok</html>', { status: 200 })],
      ['a 200 with another shape', () => json(200, { status: 'ok' })],
    ])('does not take %s as the token being fine', async (_what, token) => {
      box = stoppedBox(token);

      box.onApplicationBootstrap();
      await settle();

      expect(client.start).not.toHaveBeenCalled();
      expect(client.liftSuspension).not.toHaveBeenCalled();
    });

    it.each([
      ['a found row', () => json(200, { entry: { table: 'branches' } })],
      ['the row route finding nothing', () => json(404, { message: 'no such row', statusCode: 404 })],
      ['the row route asking for an id', () => json(400, { message: 'table and id (or pk) are required' })],
    ])('takes %s as the token being fine', async (_what, token) => {
      box = stoppedBox(token);

      box.onApplicationBootstrap();
      await settle();

      expect(client.liftSuspension).toHaveBeenCalled();
    });

    it('lifts the flag only after sync has started', async () => {
      box = stoppedBox(tokenAlive);

      box.onApplicationBootstrap();
      await settle();

      expect(client.start).toHaveBeenCalledWith({ evenIfSuspended: true });
      expect(client.liftSuspension.mock.invocationCallOrder[0]).toBeGreaterThan(
        client.start.mock.invocationCallOrder[0],
      );
    });

    it('keeps the flag and tries again when sync will not start', async () => {
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
      client.start.mockRejectedValueOnce(new Error('database went away'));
      box = stoppedBox(tokenAlive);

      box.onApplicationBootstrap();
      await settle();
      expect(client.liftSuspension).not.toHaveBeenCalled();
      expect(client.stop).toHaveBeenCalled();

      await jest.advanceTimersByTimeAsync(fiveMinutes);
      await settle();

      expect(client.liftSuspension).toHaveBeenCalled();
    });

    it('stops sync again and retries when the flag cannot be lifted', async () => {
      // A full disk. Left running, the next try would start a second set of
      // loops on top of the first.
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
      client.liftSuspension.mockImplementationOnce(() => {
        throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
      });
      box = stoppedBox(tokenAlive);

      box.onApplicationBootstrap();
      await settle();
      expect(client.stop).toHaveBeenCalledTimes(1);

      await jest.advanceTimersByTimeAsync(fiveMinutes);
      await settle();

      expect(client.start).toHaveBeenCalledTimes(2);
      expect(client.liftSuspension).toHaveBeenCalledTimes(2);
    });

    it('frees the bind lock after a failed resume', async () => {
      client.start.mockRejectedValueOnce(new Error('database went away'));
      box = stoppedBox(tokenAlive);

      box.onApplicationBootstrap();
      await settle();

      await expect(box.provision(attempt)).rejects.not.toMatchObject({ status: 409 });
    });

    it('does not hold up the box while it asks', () => {
      box = stoppedBox(tokenAlive);

      expect(box.onApplicationBootstrap()).toBeUndefined();
    });

    it('leaves alone a box that is not stopped', async () => {
      box = stoppedBox(tokenAlive);
      client.suspendedReason.mockReturnValue(null);

      box.onApplicationBootstrap();
      await settle();

      expect(urls).toEqual([]);
    });

    it('does not restart sync under a bind in progress', async () => {
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
      let release: (r: Response) => void = () => undefined;
      const held = new Promise<Response>((r) => (release = r));
      client.suspendedReason.mockReturnValue('401: Invalid phone or password');
      global.fetch = jest.fn((url: string) => {
        urls.push(url);
        return url.includes('/auth/branch/provision') ? held : Promise.resolve(tokenAlive());
      }) as unknown as typeof fetch;
      box = new ProvisioningService(client as any, {} as any, {} as any, prismaStub(), {
        role: 'client',
        enabled: true,
        remoteUrl: 'https://cloud.test/api',
        branchToken: 'in-force',
      } as SyncConfig);
      const bind = box.provision(attempt);

      box.onApplicationBootstrap();
      await settle();

      expect(client.start).not.toHaveBeenCalled();
      release(json(200, { choices: [] }));
      await bind;
    });
  });
});

describe('ProvisioningService, fetching the snapshot', () => {
  const realFetch = global.fetch;
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
  const credential = { branchId: 'b1', branchName: 'Mado', syncToken: 'new-token' };
  const attempt = { username: '+99365000000', password: 'owner-password' };

  let engine: { canReplicate: jest.Mock; resetForProvision: jest.Mock; applySnapshot: jest.Mock };
  let client: { stop: jest.Mock; start: jest.Mock; applyProvisionedConfig: jest.Mock };
  let init: RequestInit | undefined;

  const bindWith = (snapshot: () => Response) => {
    global.fetch = jest.fn(async (url: string, options: RequestInit) => {
      if (url.includes('/auth/branch/provision')) return json(200, credential);
      init = options;
      return snapshot();
    }) as unknown as typeof fetch;
    return new ProvisioningService(client as any, engine as any, { clearLocal: jest.fn() } as any, prismaStub(), {
      remoteUrl: 'https://cloud.test/api',
    } as SyncConfig).provision(attempt);
  };

  beforeEach(() => {
    init = undefined;
    engine = {
      canReplicate: jest.fn().mockResolvedValue(true),
      resetForProvision: jest.fn(),
      applySnapshot: jest.fn().mockResolvedValue(3),
    };
    client = { stop: jest.fn(), start: jest.fn(), applyProvisionedConfig: jest.fn() };
  });
  afterEach(() => {
    global.fetch = realFetch;
  });

  it.each([
    ['the connection dropping', () => { throw new Error('ECONNRESET'); }],
    ['the server failing', () => json(500, { message: 'boom' })],
    ['the token being refused', () => json(401, { message: 'invalid sync token' })],
    ['a body that is not JSON', () => new Response('<html>', { status: 200 })],
    ['JSON that is not a snapshot', () => json(200, { status: 'ok' })],
    ['a proxy 404 page', () => new Response('<html>not found</html>', { status: 404 })],
    ['a JSON 404, which the gateway never gives here', () => json(404, { message: 'Cannot GET /sync/snapshot' })],
  ])('wipes nothing on %s', async (_what, snapshot) => {
    await expect(bindWith(snapshot)).rejects.toMatchObject({ status: 502 });

    expect(engine.resetForProvision).not.toHaveBeenCalled();
    expect(client.stop).not.toHaveBeenCalled();
    expect(client.applyProvisionedConfig).not.toHaveBeenCalled();
  });

  it('loads a snapshot it got', async () => {
    await bindWith(() => json(200, { cursor: '9', tables: [] }));

    expect(engine.resetForProvision).toHaveBeenCalled();
    expect(engine.applySnapshot).toHaveBeenCalled();
  });

  it('does not wait forever', async () => {
    await bindWith(() => json(200, { cursor: '9', tables: [] }));

    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });
});

/// The owner hands over a till, the password is accepted, and then something
/// fails. The server has already replaced this box's token by then.
describe('ProvisioningService, a bind that fails after the token was issued', () => {
  const realFetch = global.fetch;
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
  const credential = { branchId: 'b2', branchName: 'Mado', syncToken: 'new-token' };
  const attempt = { username: '+99365000000', password: 'owner-password' };
  const replaced = () => json(410, { code: 'REPLACED', message: 'Another device was set up' });
  const alive = () => json(200, { entry: null });
  const dropped = () => {
    throw new Error('ECONNRESET');
  };
  const fiveMinutes = 5 * 60 * 1000;

  let engine: { canReplicate: jest.Mock; resetForProvision: jest.Mock; applySnapshot: jest.Mock };
  let client: {
    stop: jest.Mock;
    start: jest.Mock;
    applyProvisionedConfig: jest.Mock;
    suspendAfterRefusedBinding: jest.Mock;
    suspendedReason: jest.Mock;
  };
  let box: ProvisioningService | undefined;
  let tokenChecks: number;

  const bindWith = (
    { snapshot = dropped, token = replaced }: { snapshot?: () => Response; token?: () => Response },
    cfg: Partial<SyncConfig> = { branchToken: 'old-token', branchId: 'b1' },
  ) => {
    global.fetch = jest.fn(async (url: string) => {
      if (url.includes('/auth/branch/provision')) return json(200, credential);
      if (url.includes('/sync/rows')) {
        tokenChecks++;
        return token();
      }
      return snapshot();
    }) as unknown as typeof fetch;
    box = new ProvisioningService(client as any, engine as any, { clearLocal: jest.fn() } as any, prismaStub(), {
      remoteUrl: 'https://cloud.test/api',
      ...cfg,
    } as SyncConfig);
    return box;
  };

  beforeEach(() => {
    tokenChecks = 0;
    engine = {
      canReplicate: jest.fn().mockResolvedValue(true),
      resetForProvision: jest.fn(),
      applySnapshot: jest.fn().mockResolvedValue(3),
    };
    client = {
      stop: jest.fn(),
      start: jest.fn(),
      applyProvisionedConfig: jest.fn(),
      suspendAfterRefusedBinding: jest.fn(),
      suspendedReason: jest.fn().mockReturnValue(null),
    };
  });
  afterEach(() => {
    box?.onModuleDestroy();
    box = undefined;
    global.fetch = realFetch;
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('stops the box when the snapshot drops and the token is gone', async () => {
    await expect(bindWith({}).provision(attempt)).rejects.toMatchObject({ status: 502 });

    expect(client.suspendAfterRefusedBinding).toHaveBeenCalledWith('410: Another device was set up');
  });

  it('stops it when the box cannot load a snapshot at all', async () => {
    engine.canReplicate.mockResolvedValue(false);

    await expect(bindWith({}).provision(attempt)).rejects.toMatchObject({ status: 412 });

    expect(client.suspendAfterRefusedBinding).toHaveBeenCalled();
  });

  it('stops it when the failure comes after the wipe', async () => {
    engine.applySnapshot.mockRejectedValue(new Error('load failed'));

    await expect(
      bindWith({ snapshot: () => json(200, { cursor: '1', tables: [] }) }).provision(attempt),
    ).rejects.toThrow('load failed');

    expect(client.suspendAfterRefusedBinding).toHaveBeenCalled();
  });

  it('leaves it syncing when the old token still works', async () => {
    // Bound to another branch: the server replaced nothing of this box's.
    await expect(bindWith({ token: alive }).provision(attempt)).rejects.toMatchObject({ status: 502 });

    expect(client.suspendAfterRefusedBinding).not.toHaveBeenCalled();
  });

  it('asks again later when the link that failed the snapshot fails the check too', async () => {
    // The usual case. Without this the box is left selling on a dead token
    // with no flag, which is what the check is there to end.
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    let online = false;
    const service = bindWith({ token: () => (online ? replaced() : dropped()) });

    await expect(service.provision(attempt)).rejects.toMatchObject({ status: 502 });
    expect(client.suspendAfterRefusedBinding).not.toHaveBeenCalled();

    online = true;
    await jest.advanceTimersByTimeAsync(fiveMinutes);

    expect(client.suspendAfterRefusedBinding).toHaveBeenCalled();
  });

  it('stops asking once it has a clear answer', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    const service = bindWith({ token: replaced });

    await expect(service.provision(attempt)).rejects.toBeDefined();
    await jest.advanceTimersByTimeAsync(fiveMinutes * 3);

    expect(tokenChecks).toBe(1);
  });

  it('does not check the old token under a bind in progress', async () => {
    // It would get 410 for that bind's own reasons, and stop the new binding.
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    const service = bindWith({ token: dropped });
    await expect(service.provision(attempt)).rejects.toBeDefined();
    const checksSoFar = tokenChecks;

    (service as any).binding = true;
    await jest.advanceTimersByTimeAsync(fiveMinutes);

    expect(tokenChecks).toBe(checksSoFar);
  });

  it('gives the owner the real error even if recording the stop fails', async () => {
    client.suspendAfterRefusedBinding.mockRejectedValue(new Error('no space'));

    await expect(bindWith({}).provision(attempt)).rejects.toMatchObject({ status: 502 });
  });

  it('frees the box for the retry', async () => {
    const service = bindWith({ token: alive });
    await expect(service.provision(attempt)).rejects.toMatchObject({ status: 502 });

    await expect(service.provision(attempt)).rejects.toMatchObject({ status: 502 });
  });

  it('has nothing to check on a first bind, now or later', async () => {
    // No token means no answer, ever, and "no answer" would mean a timer that
    // runs for the life of the box.
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });

    await expect(bindWith({}, {}).provision(attempt)).rejects.toMatchObject({ status: 502 });

    expect(tokenChecks).toBe(0);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('leaves a box that is already stopped to its own recheck', async () => {
    client.suspendedReason.mockReturnValue('410: Another device was set up');

    await expect(bindWith({}).provision(attempt)).rejects.toMatchObject({ status: 502 });

    expect(tokenChecks).toBe(0);
    expect(client.suspendAfterRefusedBinding).not.toHaveBeenCalled();
  });

  it('does not ask about a wrong password this way', async () => {
    // No token was issued, so nothing was replaced and nothing needs watching.
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    global.fetch = jest.fn(async (url: string) => {
      if (url.includes('/auth/branch/provision')) return json(401, { message: 'Invalid credentials' });
      tokenChecks++;
      throw new Error('ECONNRESET');
    }) as unknown as typeof fetch;
    box = new ProvisioningService(client as any, engine as any, {} as any, prismaStub(), {
      remoteUrl: 'https://cloud.test/api',
      branchToken: 'old-token',
    } as SyncConfig);

    await expect(box.provision(attempt)).rejects.toMatchObject({ status: 401 });
    const checksSoFar = tokenChecks;
    await jest.advanceTimersByTimeAsync(fiveMinutes * 2);

    expect(tokenChecks).toBe(checksSoFar);
  });

  it('gives a big branch on a slow link 15 minutes', async () => {
    const timeout = jest.spyOn(AbortSignal, 'timeout');

    await bindWith({ snapshot: () => json(200, { cursor: '1', tables: [] }) }).provision(attempt);

    expect(timeout).toHaveBeenCalledWith(15 * 60 * 1000);
  });
});

/// What `/setup/status` tells the app about who may hand this till over.
///
/// The till has two places to offer the handover from and only one of them
/// carries a token: the button under the login sends none. On a working box
/// that request was refused every time, and the refusal arrived as a banner
/// that ran out before it could be read — so the button looked dead. It now
/// asks first, and the answer has to be the one `BoundBoxGuard` would give,
/// which is why both read the same function.
describe('ProvisioningService.status, on who may hand the till over', () => {
  const engine = { getStatus: async () => ({ pendingOutbox: 0 }) } as any;

  const boxThat = (client: Record<string, unknown>, staff = 1) =>
    new ProvisioningService(
      { readProvisioned: () => ({ branchId: 'branch-1' }), ...client } as any,
      engine,
      {} as any,
      prismaStub(staff),
      { remoteUrl: 'https://cloud.test/api' } as SyncConfig,
    );

  const bound = { isBound: () => true, suspendedReason: () => null };

  it('a working box asks for a signed-in manager', async () => {
    const status = await boxThat(bound).status();

    expect(status.handoverNeedsManager).toBe(true);
  });

  it('a box out of the carton does not — there is nobody to sign in as', async () => {
    const status = await boxThat({
      isBound: () => false,
      suspendedReason: () => null,
      readProvisioned: () => null,
    }).status();

    expect(status.handoverNeedsManager).toBe(false);
  });

  it('a stopped box does not: binding again is the way out of being stopped', async () => {
    const status = await boxThat({
      isBound: () => true,
      suspendedReason: () => 'the server refused this box',
    }).status();

    expect(status.handoverNeedsManager).toBe(false);
  });

  it('a box with no staff left does not — a failed re-bind must be retryable', async () => {
    const status = await boxThat(bound, 0).status();

    expect(status.handoverNeedsManager).toBe(false);
  });
});

/// A throwaway HTTP server on a port of its own, which to `fetch` is another host.
async function serveOn(
  handler: RequestListener,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer(handler);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise((r) => server.close(() => r())),
  };
}

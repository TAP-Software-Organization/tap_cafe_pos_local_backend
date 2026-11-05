import { ProvisioningService } from './provisioning.service';
import type { SyncConfig } from './sync.config';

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

  let client: { suspendAfterRefusedBinding: jest.Mock; stop: jest.Mock };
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
    return new ProvisioningService(client as any, {} as any, {} as any, {
      remoteUrl: 'https://cloud.test/api',
      ...cfg,
    } as SyncConfig);
  };

  const attempt = { username: '+99365000000', password: 'wrong-one' };

  beforeEach(() => {
    urls = [];
    client = { suspendAfterRefusedBinding: jest.fn(), stop: jest.fn() };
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

    afterEach(() => jest.useRealTimers());

    it('stops at five, without asking the server a sixth time', async () => {
      const service = serviceWith(wrongPassword, undefined, {});
      await tryFive(service);

      const refused = await service.provision(attempt).catch((e) => e);

      expect(refused.status).toBe(429);
      expect(refused.message).toContain('15 минут');
      expect(bindCalls()).toBe(5);
    });

    it('holds when the attempts arrive side by side', async () => {
      const service = serviceWith(wrongPassword, undefined, {});

      await Promise.allSettled(Array.from({ length: 20 }, () => service.provision(attempt)));

      expect(bindCalls()).toBe(5);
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
});

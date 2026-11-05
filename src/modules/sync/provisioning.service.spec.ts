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
});

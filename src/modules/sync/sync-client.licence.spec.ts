import { Logger } from '@nestjs/common';
import { SyncClientService } from './sync-client.service';
import { HttpSyncTransport } from './sync-http.transport';
import type { SyncConfig } from './sync.config';

const HOUR = 60 * 60 * 1000;

/// Fetching a licence is the least important thing the sync client does, so
/// what is under test is mostly what it must not do: hold up replication, make
/// a failure anyone's problem, or say a word to the cloud on a box with no key.
describe('the sync client fetching a licence', () => {
  const engine = {
    bootstrap: async () => undefined,
    getCursor: async () => 0n,
    pendingBatch: async () => [],
    patchState: async () => undefined,
    retryParked: async () => 0,
    setRowFetcher: () => undefined,
    healthReport: async () => ({}),
    latestMigration: async () => null,
  } as never;
  const notify = { start: async () => true, on: () => undefined } as never;
  const images = {
    reconcile: async () => undefined,
    reconcileUpstream: async () => undefined,
  } as never;

  const cfg = (): SyncConfig =>
    ({
      role: 'client',
      enabled: true,
      selfNode: 'box-a',
      schema: '20261001_x',
      transport: 'http',
      remoteUrl: 'https://sync.example/api',
      branchToken: 'branch-token',
      branchId: 'branch-a',
      longPollSeconds: 1,
      pushIntervalMs: 60_000,
      reconnectMs: 60_000,
      batchSize: 200,
    }) as unknown as SyncConfig;

  const signed = { payload: 'p', signature: 's' };
  let inbox: { enabled: boolean; accept: jest.Mock };
  let answer: () => Promise<Response>;
  let licenceCalls: { url: string; init: RequestInit }[];
  let clients: SyncClientService[];

  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status });

  beforeEach(() => {
    inbox = { enabled: true, accept: jest.fn() };
    answer = async () => json(signed);
    licenceCalls = [];
    clients = [];
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(global, 'fetch').mockImplementation((async (url: string, init: RequestInit) => {
      if (String(url).endsWith('/sync/licence')) {
        licenceCalls.push({ url: String(url), init });
        return answer();
      }
      // The long poll: stays open until the client lets go of it.
      return new Promise((_, reject) => {
        init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });
    }) as never);
  });

  afterEach(async () => {
    for (const client of clients) await client.stop();
    jest.restoreAllMocks();
  });

  const client = (licence?: typeof inbox | null) => {
    const c = new SyncClientService(
      engine,
      notify,
      images,
      cfg(),
      licence === null ? undefined : (licence ?? inbox),
    );
    clients.push(c);
    return c;
  };

  /// The fetch is detached, so give it a moment to land.
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

  it('asks when it connects, on the branch token, and passes the answer on', async () => {
    await client().start();
    await settle();

    expect(licenceCalls).toHaveLength(1);
    expect(licenceCalls[0].url).toBe('https://sync.example/api/sync/licence');
    expect(licenceCalls[0].init.headers).toMatchObject({
      authorization: 'Bearer branch-token',
      'x-sync-node': 'box-a',
      'x-sync-schema': '20261001_x',
    });
    expect(inbox.accept).toHaveBeenCalledWith(signed, 'cloud');
  });

  it('asks again every hour while it runs', async () => {
    const timers = jest.spyOn(global, 'setInterval');
    await client().start();
    await settle();

    const hourly = timers.mock.calls.find(([, ms]) => ms === HOUR);
    (hourly![0] as () => void)();
    await settle();

    expect(licenceCalls).toHaveLength(2);
  });

  it('stops asking when it stops', async () => {
    const timers = jest.spyOn(global, 'setInterval');
    const stopped = jest.spyOn(global, 'clearInterval');
    const c = client();
    await c.start();
    const handle = timers.mock.results[timers.mock.calls.findIndex(([, ms]) => ms === HOUR)].value;

    await c.stop();

    expect(stopped).toHaveBeenCalledWith(handle);
  });

  it('asks again when the link comes back', async () => {
    let reconnected: () => void = () => undefined;
    // HTTP itself never reconnects, so the socket's call is played by hand.
    (jest.spyOn(HttpSyncTransport.prototype, 'onReconnect') as jest.SpyInstance).mockImplementation(
      (handler: () => void) => {
        reconnected = handler;
      },
    );
    await client().start();
    await settle();

    reconnected();
    await settle();

    expect(licenceCalls).toHaveLength(2);
  });

  it('never has two requests out at once', async () => {
    let release: (r: Response) => void = () => undefined;
    answer = () => new Promise((resolve) => (release = resolve));
    const timers = jest.spyOn(global, 'setInterval');
    await client().start();
    await settle();

    const hourly = timers.mock.calls.find(([, ms]) => ms === HOUR);
    (hourly![0] as () => void)();
    await settle();

    expect(licenceCalls).toHaveLength(1);
    release(json(signed));
  });

  it('does not ask at all on a box with no key', async () => {
    inbox.enabled = false;

    await client().start();
    await settle();

    expect(licenceCalls).toHaveLength(0);
  });

  it('does not ask where nothing receives it, which is the server', async () => {
    await client(null).start();
    await settle();

    expect(licenceCalls).toHaveLength(0);
  });

  it('keeps what is held when the cloud has none', async () => {
    answer = async () => json({ code: 'NO_LICENCE' }, 404);

    await client().start();
    await settle();

    expect(inbox.accept).not.toHaveBeenCalled();
    expect(Logger.prototype.warn).not.toHaveBeenCalled();
  });

  it('only logs a server error', async () => {
    answer = async () => json({}, 502);

    await expect(client().start()).resolves.toBe('started');
    await settle();

    expect(inbox.accept).not.toHaveBeenCalled();
    expect(Logger.prototype.warn).toHaveBeenCalledWith(expect.stringContaining('licence fetch'));
  });

  it('only logs a dead network', async () => {
    answer = async () => {
      throw new Error('getaddrinfo ENOTFOUND');
    };

    await expect(client().start()).resolves.toBe('started');
    await settle();

    expect(Logger.prototype.warn).toHaveBeenCalledWith(expect.stringContaining('ENOTFOUND'));
  });

  it('only logs an answer that is not json', async () => {
    answer = async () => new Response('<html>a captive portal</html>', { status: 200 });

    await client().start();
    await settle();

    expect(inbox.accept).not.toHaveBeenCalled();
    expect(Logger.prototype.warn).toHaveBeenCalled();
  });

  it('does not hold sync up, however long the cloud takes', async () => {
    answer = () => new Promise(() => undefined);

    await expect(client().start()).resolves.toBe('started');
  });

  it('tries again after a failure rather than wedging', async () => {
    answer = async () => {
      throw new Error('down');
    };
    const timers = jest.spyOn(global, 'setInterval');
    await client().start();
    await settle();
    answer = async () => json(signed);

    const hourly = timers.mock.calls.find(([, ms]) => ms === HOUR);
    (hourly![0] as () => void)();
    await settle();

    expect(inbox.accept).toHaveBeenCalledTimes(1);
  });
});

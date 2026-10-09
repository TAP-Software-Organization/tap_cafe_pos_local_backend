import { SyncClientService } from './sync-client.service';
import type { SyncConfig } from './sync.config';
import type { HealthReport } from './sync.types';

/// When the box speaks up about itself.
///
/// Two minutes is not arbitrary: the server calls a box stuck after fifteen,
/// so the report has to be several times finer than the judgement made from
/// it. And errors arrive in bursts — a flapping socket makes one every few
/// seconds — so "on every error" has to mean "promptly", not "every time".
/// And whether "online" means anything.
///
/// A box with an empty outbox reaches nobody, and used to read that as a
/// healthy connection: the push loop declared the peer present every few
/// seconds and overwrote the pull loop's "not connected". A box that had not
/// reached the server all day reported itself online, with no error — to
/// anyone who asked, and now to the server's own health view, which exists to
/// catch exactly that.
describe('what counts as being online', () => {
  const engineFor = (pending: unknown[]) =>
    ({
      pendingBatch: async () => pending,
      pendingCount: async () => pending.length,
      markSynced: async () => undefined,
      patchState: async (p: Record<string, unknown>) => {
        patched.push(p);
      },
      healthReport: async () => ({}) as never,
    }) as never;

  let patched: Record<string, unknown>[];
  beforeEach(() => {
    patched = [];
  });

  const clientWith = (engine: never, transport: unknown) => {
    const c = new SyncClientService(
      engine,
      { start: async () => true, on: () => undefined } as never,
      { uploadForEntries: async () => undefined } as never,
      { role: 'client', enabled: true, selfNode: 'box-a', batchSize: 200 } as unknown as SyncConfig,
    );
    (c as unknown as { transport: unknown }).transport = transport;
    return c as unknown as { runOnce(): Promise<unknown> };
  };

  const row = { id: 1n, tableName: 'orders', rowPk: '{"id":"a"}', op: 'INSERT', payload: {}, rowVersion: 1, origin: 'box-a', occurredAt: new Date() };

  it('is not claimed by a box that never spoke to anyone', async () => {
    // Nothing to push, so nothing was sent and nothing was learned.
    await clientWith(engineFor([]), { push: async () => ({ ackId: '0' }) }).runOnce();

    expect(patched.some((p) => p['online'] === true)).toBe(false);
  });

  it('is claimed once the peer has actually answered', async () => {
    // So the test above is about the evidence and not about the harness.
    await clientWith(engineFor([row]), { push: async () => ({ ackId: '1' }) }).runOnce();

    expect(patched.some((p) => p['online'] === true)).toBe(true);
  });
});

describe('how often a box reports its health', () => {
  const report = { node: 'box-a', parked: 0 } as unknown as HealthReport;
  let sent: HealthReport[];
  let fails: string | null;

  const engine = {
    healthReport: async () => report,
    patchState: async () => undefined,
  } as never;

  const transport = {
    sendHealth: async (r: HealthReport) => {
      if (fails) throw new Error(fails);
      sent.push(r);
    },
  };

  /// A client with its transport already in place — start() would dial out,
  /// and this is about the schedule, not the connection.
  const client = () => {
    const c = new SyncClientService(
      engine,
      { start: async () => true, on: () => undefined } as never,
      {} as never,
      { role: 'client', enabled: true, selfNode: 'box-a' } as unknown as SyncConfig,
    );
    (c as unknown as { transport: unknown }).transport = transport;
    return c as unknown as {
      reportHealthSoon(): void;
      patchOnline(online: boolean, error?: string): Promise<void>;
    };
  };

  beforeEach(() => {
    jest.useFakeTimers();
    sent = [];
    fails = null;
  });
  afterEach(() => jest.useRealTimers());

  /// The send is detached, so let the microtasks run before looking.
  const settle = async () => {
    await Promise.resolve();
    await Promise.resolve();
  };

  it('speaks up when something goes wrong, without waiting for its turn', async () => {
    // A box that only spoke every two minutes would hide the first two
    // minutes of every outage, which is most of the short ones.
    await client().patchOnline(false, 'push: sync socket not connected');
    await settle();

    expect(sent).toHaveLength(1);
  });

  it('says nothing extra when all is well', async () => {
    await client().patchOnline(true);
    await settle();

    expect(sent).toHaveLength(0);
  });

  it('does not repeat itself through a burst of errors', async () => {
    const c = client();

    for (let i = 0; i < 20; i++) await c.patchOnline(false, `flap ${i}`);
    await settle();

    expect(sent).toHaveLength(1);
  });

  it('speaks again once the burst is over', async () => {
    const c = client();
    await c.patchOnline(false, 'first');
    await settle();

    jest.advanceTimersByTime(11_000);
    await c.patchOnline(false, 'and later, still broken');
    await settle();

    expect(sent).toHaveLength(2);
  });

  it('keeps the box running when the peer will not take the report', async () => {
    // The least important thing the box does. A server with no such endpoint
    // yet, or one that is simply down, must cost a log line and nothing else.
    fails = '404 Not Found';
    const c = client();

    await expect(c.patchOnline(false, 'boom')).resolves.toBeUndefined();
    await settle();
  });
});

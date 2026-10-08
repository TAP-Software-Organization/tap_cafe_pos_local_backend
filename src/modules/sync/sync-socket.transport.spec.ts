import { SocketSyncTransport } from './sync-socket.transport';
import type { SyncConfig } from './sync.config';

/// A request waits for the peer's ack with a thirty-second timer behind it.
/// When the socket drops, that timer used to be the only thing left: it fired
/// half a minute later into a caller that had long since moved on, and the
/// rejection had nobody to belong to. On 8 October that ended the box process.
///
/// So a disconnect settles what is waiting, there and then, with a reason.

type Handler = (...args: unknown[]) => void;

class FakeSocket {
  connected = true;
  /// Only touched to name the transport in the connect log line.
  readonly io = { engine: { transport: { name: 'websocket' } } };
  readonly handlers = new Map<string, Handler[]>();
  /// Acks the peer owes us, in emit order.
  readonly acks: ((res: unknown) => void)[] = [];

  on(event: string, fn: Handler) {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), fn]);
  }
  once(event: string, fn: Handler) {
    this.on(event, fn);
  }
  emit(_event: string, _payload: unknown, ack: (res: unknown) => void) {
    this.acks.push(ack);
  }
  removeAllListeners() {}
  close() {}

  fire(event: string, ...args: unknown[]) {
    for (const h of this.handlers.get(event) ?? []) h(...args);
  }
}

let socket: FakeSocket;

jest.mock('socket.io-client', () => ({
  io: () => socket,
}));

describe('a request whose peer goes away', () => {
  const cfg = {
    remoteUrl: 'https://example.test/api',
    selfNode: 'local',
    branchToken: 't',
    branchId: 'b',
    reconnectMs: 1000,
  } as unknown as SyncConfig;

  let transport: SocketSyncTransport;

  beforeEach(async () => {
    jest.useFakeTimers();
    socket = new FakeSocket();
    transport = new SocketSyncTransport(cfg);
    const started = transport.start();
    socket.fire('connect');
    await started;
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  /// The pull the reconnect handler starts, with the socket dropping under it.
  const pending = () => {
    const p = transport.pull('0', 'b');
    // Attached immediately: an assertion on a rejection has to be waiting for
    // it before it happens, or the test itself leaks the thing it is about.
    const settled = p.then(
      () => ({ ok: true as const }),
      (e: Error) => ({ ok: false as const, message: e.message }),
    );
    return settled;
  };

  it('is refused as soon as the socket drops, not in thirty seconds', async () => {
    const settled = pending();

    socket.connected = false;
    socket.fire('disconnect', 'io server disconnect');

    // No clock advanced at all.
    expect(await settled).toEqual({
      ok: false,
      message: 'sync socket disconnected (io server disconnect)',
    });
  });

  it('says why, so the log names the cause rather than a timeout', async () => {
    const settled = pending();

    socket.fire('disconnect', 'transport close');

    expect((await settled as { message: string }).message).toContain('transport close');
  });

  it('disarms the timer there and then, not when it finally fires', async () => {
    // Asserted before any clock moves: a timer that is merely harmless when it
    // goes off is still a timer holding the loop for thirty seconds, and the
    // count after advancing cannot tell the two apart.
    const before = jest.getTimerCount();
    const settled = pending();
    expect(jest.getTimerCount()).toBe(before + 1);

    socket.fire('disconnect', 'io server disconnect');
    await settled;

    expect(jest.getTimerCount()).toBe(before);
  });

  it('forgets a request the moment it is answered', async () => {
    // Reaching into the set on purpose: its emptiness has no outward sign, and
    // left unasserted this grows by one entry per request for as long as the
    // box is up — which is weeks.
    const inFlight = () =>
      (transport as unknown as { pending: Set<unknown> }).pending.size;

    const settled = transport.pull('0', 'b');
    expect(inFlight()).toBe(1);

    socket.acks[0]({ entries: [], nextCursor: '5' });
    await settled;

    expect(inFlight()).toBe(0);
  });

  it('still times out when the socket simply never answers', async () => {
    // The disconnect is not the only way this ends; a peer that holds the
    // connection open and says nothing must still release the caller.
    const settled = pending();

    jest.advanceTimersByTime(30_000);

    expect(await settled).toEqual({ ok: false, message: 'sync:pull timed out' });
  });

  it('keeps nothing pending once the peer answers', async () => {
    const settled = transport.pull('0', 'b');
    socket.acks[0]({ entries: [], nextCursor: '5' });

    await expect(settled).resolves.toEqual({ entries: [], nextCursor: '5' });
    jest.advanceTimersByTime(60_000);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('settles what is waiting when the client is stopped', async () => {
    const settled = pending();

    transport.stop();

    expect((await settled as { message: string }).message).toBe('sync socket stopped');
    // Past the request's own thirty seconds: nothing of its making is left.
    // (The second it waits through first is start()'s own resolve timer, which
    // is harmless and not what this is about.)
    jest.advanceTimersByTime(60_000);
    expect(jest.getTimerCount()).toBe(0);
  });
});

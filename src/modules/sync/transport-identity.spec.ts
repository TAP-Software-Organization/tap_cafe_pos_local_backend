import { HttpSyncTransport } from './sync-http.transport';
import { SocketSyncTransport } from './sync-socket.transport';
import type { SyncConfig } from './sync.config';

/// What the box tells the peer about itself, on every request.
///
/// The server hands a box every row of its branch except the ones that box
/// wrote — so it has to know which box is asking. A box it cannot name is
/// served only the server's own rows, never a neighbouring box's, and that is
/// a silent loss: sync looks healthy and the orders another till took simply
/// never arrive. The socket says this once in its handshake; HTTP has no
/// handshake, so every request carries it.
describe('how the box identifies itself to the peer', () => {
  const NODE = 'f9e3a683-29fe-473d-b46a-992ca2cef261';

  const cfg = {
    remoteUrl: 'https://peer.test/api',
    selfNode: NODE,
    branchToken: 'tok',
    branchId: 'branch-1',
    schema: '20261008140000_sync_parked',
    longPollSeconds: 1,
  } as unknown as SyncConfig;

  let sent: { url: string; headers: Record<string, string> }[];

  beforeEach(() => {
    sent = [];
    global.fetch = (async (url: string | URL, init?: RequestInit) => {
      sent.push({
        url: String(url),
        headers: (init?.headers ?? {}) as Record<string, string>,
      });
      return {
        ok: true,
        status: 200,
        json: async () => ({ entries: [], nextCursor: '1', entry: null, applied: 0 }),
      } as unknown as Response;
    }) as typeof fetch;
  });

  describe('over HTTP, where there is no handshake to say it in', () => {
    const transport = () => new HttpSyncTransport(cfg);

    it('names itself when pulling', async () => {
      await transport().pull('0', 'branch-1');

      expect(sent[0].headers['x-sync-node']).toBe(NODE);
    });

    it('names itself when pushing', async () => {
      await transport().push(NODE, []);

      expect(sent[0].headers['x-sync-node']).toBe(NODE);
    });

    it('names itself when asking for a missing parent', async () => {
      await transport().fetchRow('orders', 'abc');

      expect(sent[0].url).toContain('/sync/rows');
      expect(sent[0].headers['x-sync-node']).toBe(NODE);
    });

    it('still says how far it is migrated', async () => {
      // The peer strips columns this box has not reached. Losing this while
      // adding the name would trade one silent failure for another.
      await transport().pull('0');

      expect(sent[0].headers['x-sync-schema']).toBe('20261008140000_sync_parked');
    });
  });

  describe('over the socket, whose one HTTP request misses the handshake', () => {
    it('names itself and its schema when asking for a missing parent', async () => {
      // fetchRow is deliberately plain HTTP even on the socket transport, so
      // it is the one call that has to repeat what the handshake already said.
      await new SocketSyncTransport(cfg).fetchRow('orders', 'abc', 'branch-1');

      expect(sent[0].headers['x-sync-node']).toBe(NODE);
      expect(sent[0].headers['x-sync-schema']).toBe('20261008140000_sync_parked');
    });
  });

  it('says nothing about a schema it does not know', async () => {
    // A box whose migration folder could not be read claims nothing rather
    // than guessing — the header must be absent, not empty.
    const unknown = { ...cfg, schema: null } as unknown as SyncConfig;

    await new HttpSyncTransport(unknown).pull('0');

    expect(sent[0].headers['x-sync-schema']).toBeUndefined();
    expect(sent[0].headers['x-sync-node']).toBe(NODE);
  });
});

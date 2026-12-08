import { Logger } from '@nestjs/common';
import { io, type Socket } from 'socket.io-client';
import type { SyncConfig } from './sync.config';
import type { SyncTransport } from './sync-transport';
import type { HealthReport, PullResponse, PushResponse, WireEntry } from './sync.types';
import { detached } from '../../common/detached';

/**
 * One socket carrying both directions.
 *
 * The cafe still dials out — it is behind NAT and nothing can reach in — but
 * once the socket is up it is genuinely bidirectional: the local backend emits
 * pushes, and the remote emits `sync:changes` the instant its own database
 * says there is something for this branch. Neither side polls.
 *
 * That replaces a long-poll that cost, per branch, a connection re-established
 * every 25 seconds and a 400ms server-side wait loop — multiplied by every cafe
 * on the estate.
 *
 * Socket.IO negotiates HTTP long-polling by itself where WebSocket is blocked,
 * so this is not a bet on clean networks.
 */
export class SocketSyncTransport implements SyncTransport {
  readonly name = 'socket' as const;
  private readonly log = new Logger(SocketSyncTransport.name);
  private socket?: Socket;
  private changeHandler?: (res: PullResponse) => void | Promise<void>;
  private reconnectHandler?: () => void;
  private commandHandler?: () => void;
  private everConnected = false;

  constructor(private readonly cfg: SyncConfig) {}

  start(): Promise<void> {
    const url = `${this.cfg.remoteUrl}`.replace(/\/api\/?$/, '');
    const socket = io(`${url}/sync`, {
      transports: ['websocket', 'polling'],
      auth: {
        node: this.cfg.selfNode,
        token: this.cfg.branchToken,
        branchId: this.cfg.branchId,
        schema: this.cfg.schema ?? undefined,
      },
      reconnection: true,
      reconnectionDelay: this.cfg.reconnectMs,
      reconnectionDelayMax: 30000,
      timeout: 20000,
    });
    this.socket = socket;

    socket.on('connect', () => {
      this.log.log(`sync socket connected (${socket.io.engine.transport.name})`);
      // A reconnect means the peer may have moved on while we were away, and
      // our own outbox may have piled up — the client drains and catches up.
      if (this.everConnected) this.reconnectHandler?.();
      this.everConnected = true;
    });
    socket.on('disconnect', (why) => {
      this.log.warn(`sync socket disconnected (${why})`);
      // Nothing is going to answer these now. Settle them here, where the
      // reason is known, instead of leaving timers to fire into an empty room
      // thirty seconds later — by then the caller has moved on and the
      // rejection has nobody to belong to.
      this.failPending(`sync socket disconnected (${why})`);
    });
    socket.on('connect_error', (e) => this.log.warn(`sync socket: ${e.message}`));

    socket.on('sync:changes', (res: PullResponse) => {
      detached(this.log, 'peer push handler', this.changeHandler?.(res));
    });

    // A command from the cabinet is waiting (a nudge; the box fetches it).
    socket.on('sync:command', () => this.commandHandler?.());

    // Resolve on the first connection, but never reject: the transport retries
    // forever on its own, and a cafe that boots with no internet must still
    // come up and keep capturing writes.
    return new Promise((resolve) => {
      socket.once('connect', () => resolve());
      setTimeout(resolve, 1000);
    });
  }

  stop(): void {
    this.failPending('sync socket stopped');
    this.socket?.removeAllListeners();
    this.socket?.close();
    this.socket = undefined;
  }

  /// Settle every request still waiting for an ack, now, with a reason.
  private failPending(why: string): void {
    const waiting = [...this.pending];
    this.pending.clear();
    for (const p of waiting) {
      clearTimeout(p.timer);
      p.reject(new Error(why));
    }
  }

  connected(): boolean {
    return !!this.socket?.connected;
  }

  push(node: string, entries: WireEntry[]): Promise<PushResponse> {
    return this.request<PushResponse>('sync:push', { node, entries });
  }

  /**
   * Catch-up read, used on connect and after an outage.
   *
   * Unlike HTTP this returns immediately with whatever is already there —
   * waiting would be pointless when the peer pushes new work as it happens.
   */
  pull(since: string, branchId?: string): Promise<PullResponse> {
    return this.request<PullResponse>('sync:pull', { since, branchId });
  }

  onChanges(handler: (res: PullResponse) => void | Promise<void>): void {
    this.changeHandler = handler;
  }

  onReconnect(handler: () => void): void {
    this.reconnectHandler = handler;
  }

  onCommand(handler: () => void): void {
    this.commandHandler = handler;
  }

  /**
   * One row by primary key, over plain HTTP rather than the socket.
   *
   * Deliberately the same `GET /sync/rows` the HTTP transport uses: that is
   * the endpoint the server half is building, and inventing a second way to
   * ask the same question is how two sides drift apart. It is also a rare,
   * one-off question — not worth a socket event and its own ack handling.
   */
  async fetchRow(table: string, id: string, branchId?: string): Promise<WireEntry | null> {
    const branch = branchId ? `&branch=${encodeURIComponent(branchId)}` : '';
    const url =
      `${this.cfg.remoteUrl}/sync/rows` +
      `?table=${encodeURIComponent(table)}&id=${encodeURIComponent(id)}${branch}`;
    const resp = await fetch(url, {
      headers: {
        authorization: `Bearer ${this.cfg.branchToken}`,
        // This one request goes out over HTTP rather than the socket, so it
        // misses the handshake that would otherwise say both of these. The
        // schema matters as much as the name: without it the peer sends
        // columns this box has not migrated to yet, and the row it was asked
        // for arrives in a form that cannot be applied.
        'x-sync-node': this.cfg.selfNode,
        ...(this.cfg.schema ? { 'x-sync-schema': this.cfg.schema } : {}),
      },
      signal: AbortSignal.timeout(10_000),
    });
    if (!resp.ok) throw new Error(`${resp.status} ${resp.statusText}`);
    const body = (await resp.json()) as { entry?: WireEntry | null };
    return body?.entry ?? null;
  }

  async sendHealth(report: HealthReport): Promise<void> {
    // Over the socket, unlike fetchRow: the peer is already holding this
    // connection and knows which box it belongs to, so there is nothing an
    // HTTP round trip would add.
    await this.request<{ ok: boolean }>('sync:health', report);
  }

  /** Emit with an ack, surfacing a peer-side error as a rejection. */
  private request<T>(event: string, payload: unknown): Promise<T> {
    const socket = this.socket;
    if (!socket?.connected) return Promise.reject(new Error('sync socket not connected'));
    return new Promise<T>((resolve, reject) => {
      const entry = {
        timer: setTimeout(() => {
          this.pending.delete(entry);
          reject(new Error(`${event} timed out`));
        }, 30000),
        reject,
      };
      this.pending.add(entry);
      socket.emit(event, payload, (res: any) => {
        this.pending.delete(entry);
        clearTimeout(entry.timer);
        if (res && res.error) reject(new Error(res.error));
        else resolve(res as T);
      });
    });
  }

  /// Requests that have been emitted and not yet answered, so a disconnect can
  /// settle them instead of leaving their timers running.
  private readonly pending = new Set<{
    timer: ReturnType<typeof setTimeout>;
    reject: (err: Error) => void;
  }>();
}

import { Inject, Logger, OnModuleInit } from '@nestjs/common';
import {
  OnGatewayConnection,
  OnGatewayDisconnect,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import type { Server, Socket } from 'socket.io';
import { SyncEngineService } from './sync-engine.service';
import { SyncNotifyService } from './sync-notify.service';
import { SyncTokensService } from './sync-tokens.service';
import { SYNC_CONFIG } from './sync.config';
import type { SyncConfig } from './sync.config';
import { fromWire, toWire } from './sync.types';
import type { PullResponse, PushResponse, WireEntry } from './sync.types';
import { detached } from '../../common/detached';

/**
 * The server half of socket sync — runs on the remote, accepts one socket per
 * cafe.
 *
 * It exists because the connection can only be opened from the cafe side: the
 * box sits behind a router nobody at the company administers. Once open, the
 * socket carries both directions, so the remote can hand a branch its changes
 * the moment they are written instead of waiting to be asked.
 *
 * Each branch is put in its own room, which is what keeps one cafe's data off
 * every other cafe's socket.
 */
@WebSocketGateway({ namespace: '/sync', cors: { origin: '*' } })
export class SyncGateway implements OnModuleInit, OnGatewayConnection, OnGatewayDisconnect {
  private readonly log = new Logger(SyncGateway.name);
  @WebSocketServer() server!: Server;

  constructor(
    private readonly engine: SyncEngineService,
    private readonly notify: SyncNotifyService,
    private readonly tokens: SyncTokensService,
    @Inject(SYNC_CONFIG) private readonly cfg: SyncConfig,
  ) {}

  async onModuleInit() {
    if (this.cfg.role !== 'server') return;

    // Every write this node authors becomes a nudge to the branches that care.
    // Reading the outbox is what decides *which* branches — the notification
    // itself only says that something happened.
    await this.notify.start(this.cfg.databaseUrl).catch(() => false);
    this.notify.on((node) => {
      if (node === this.cfg.selfNode) detached(this.log, 'fan-out', this.fanOut());
    });
    this.log.log('sync gateway ready on /sync');
  }

  async handleConnection(client: Socket) {
    const auth = (client.handshake.auth ?? {}) as Record<string, string>;
    if (this.cfg.role !== 'server') return client.disconnect();

    const resolved = await this.tokens.resolve(auth.token).catch(() => null);
    if (!resolved) {
      this.log.warn('sync socket rejected: bad token');
      return client.disconnect();
    }
    // The branch comes from the credential, not from the handshake — a cafe
    // cannot ask to be a different one. Only while no per-branch token has been
    // issued does the shared secret let the client name itself.
    const branchId = resolved.branchId ?? auth.branchId ?? '';
    client.data.branchId = branchId;
    client.data.node = auth.node || 'local';
    if (branchId) client.join(`sync:${branchId}`);
    client.join('sync:all');
    // Left undefined until the client's own catch-up pull establishes where it
    // is. Fanning out before that would replay the whole outbox from zero to a
    // cafe that already holds most of it.
    client.data.cursor = undefined;
    this.log.log(`branch connected: ${branchId || '(unscoped)'} as ${client.data.node}`);
    client.emit('sync:ready', { ok: true, node: this.cfg.selfNode });
  }

  handleDisconnect(client: Socket) {
    if (client.data?.branchId) this.log.log(`branch disconnected: ${client.data.branchId}`);
  }

  /** A cafe shipping its outbox upstream. */
  @SubscribeMessage('sync:push')
  async onPush(client: Socket, body: { node: string; entries: WireEntry[] }): Promise<PushResponse | { error: string }> {
    try {
      const entries = (body?.entries ?? []).map(fromWire);
      const res = await this.engine.apply(entries, body?.node ?? client.data.node);
      return {
        applied: res.applied,
        conflicts: res.conflicts,
        ackId: res.throughId.toString(),
      };
    } catch (e: any) {
      this.log.error(`push from ${client.data?.branchId}: ${e?.message ?? e}`);
      // Returned rather than thrown: the client must be able to tell a refused
      // batch from a dropped connection, and only retry the former.
      return { error: e?.message ?? 'apply failed' };
    }
  }

  /** A cafe catching up after a reconnect. */
  @SubscribeMessage('sync:pull')
  async onPull(client: Socket, body: { since?: string; branchId?: string }): Promise<PullResponse | { error: string }> {
    try {
      const since = BigInt(body?.since ?? '0');
      const branch = body?.branchId || client.data?.branchId || undefined;
      const entries = await this.engine.serve(since, undefined, branch);
      // Remember where this socket has been served to, so the live fan-out
      // continues from here instead of resending what this pull just returned.
      client.data.cursor = entries.length ? entries[entries.length - 1].id : since;
      return {
        entries: entries.map(toWire),
        nextCursor: (entries.length ? entries[entries.length - 1].id : since).toString(),
      };
    } catch (e: any) {
      this.log.error(`pull from ${client.data?.branchId}: ${e?.message ?? e}`);
      return { error: e?.message ?? 'serve failed' };
    }
  }

  /**
   * Push new remote-authored changes to every connected branch.
   *
   * Each socket is served from its own cursor, because branches reconnect at
   * different times and a shared cursor would skip whatever a late arrival
   * missed. Sending only to sockets that are actually connected is what makes
   * this cheap: an offline cafe costs nothing here and catches up on its own.
   */
  private async fanOut(): Promise<void> {
    if (!this.server) return;
    const sockets = await this.server.in('sync:all').fetchSockets();
    for (const s of sockets) {
      const branchId = (s.data as any)?.branchId || undefined;
      const cursor: bigint | undefined = (s.data as any)?.cursor;
      // Still catching up on its own; its pull will cover this change.
      if (cursor === undefined) continue;
      try {
        const entries = await this.engine.serve(cursor, undefined, branchId);
        if (!entries.length) continue;
        (s.data as any).cursor = entries[entries.length - 1].id;
        const payload: PullResponse = {
          entries: entries.map(toWire),
          nextCursor: entries[entries.length - 1].id.toString(),
        };
        s.emit('sync:changes', payload);
      } catch (e: any) {
        this.log.warn(`fanOut to ${branchId}: ${e?.message ?? e}`);
      }
    }
  }
}

import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { SyncEngineService } from './sync-engine.service';
import { SyncNotifyService } from './sync-notify.service';
import { HttpSyncTransport } from './sync-http.transport';
import { SocketSyncTransport } from './sync-socket.transport';
import { SYNC_CONFIG } from './sync.config';
import type { SyncConfig } from './sync.config';
import type { SyncTransport } from './sync-transport';
import { fromWire, toWire } from './sync.types';
import type { PullResponse, WireEntry } from './sync.types';

/**
 * The outbound sync client that runs on the local backend. It dials out to the
 * remote (the cafe box is behind NAT, remote can't reach in) and keeps
 * replication alive for as long as the process lives:
 *
 *   - upstream: drains the local outbox the moment the database says there is
 *     something to send, and just keeps the durable queue when offline.
 *   - downstream: over the socket the remote pushes changes as they happen;
 *     over HTTP the client long-polls. Either way they arrive automatically.
 *
 * Nothing here knows how bytes travel — that is {@link SyncTransport} — and
 * nothing here decides who wins a conflict, which is the engine's job. This
 * class only sequences the two.
 */
@Injectable()
export class SyncClientService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger(SyncClientService.name);
  private stopped = false;
  private pushWake?: () => void;
  private transport?: SyncTransport;
  /** Serialises applies so a socket burst cannot interleave with a catch-up. */
  private applying: Promise<void> = Promise.resolve();

  constructor(
    private readonly engine: SyncEngineService,
    private readonly notify: SyncNotifyService,
    @Inject(SYNC_CONFIG) private readonly cfg: SyncConfig,
  ) {}

  async onModuleInit() {
    if (this.cfg.role !== 'client' || !this.cfg.enabled) {
      this.log.log(`sync client disabled (role=${this.cfg.role}, enabled=${this.cfg.enabled})`);
      return;
    }
    if (!this.cfg.remoteUrl || !this.cfg.branchToken) {
      this.log.warn('sync client not started: REMOTE_SYNC_URL / BRANCH_SYNC_TOKEN not set');
      return;
    }

    // Initial full sync of any pre-existing rows, then run forever.
    await this.engine.bootstrap().catch((e) => this.log.error(`bootstrap: ${e.message}`));

    // Drain the instant a local write lands, rather than on the next tick of a
    // timer. Writes the peer authored arrive tagged with the peer's node and
    // must not wake the push loop — they are not ours to ship back.
    await this.notify.start(this.cfg.databaseUrl).catch(() => false);
    this.notify.on((node) => {
      if (node === this.cfg.selfNode) this.kick();
    });

    this.transport = this.cfg.transport === 'http'
      ? new HttpSyncTransport(this.cfg)
      : new SocketSyncTransport(this.cfg);

    this.transport.onChanges((res) => this.enqueueApply(res));
    this.transport.onReconnect(() => {
      this.kick();
      void this.catchUp();
    });

    await this.transport.start();
    this.log.log(
      `sync client → ${this.cfg.remoteUrl} via ${this.transport.name} (node=${this.cfg.selfNode})`,
    );

    void this.pushLoop();
    void this.pullLoop();
  }

  async onModuleDestroy() {
    this.stopped = true;
    this.pushWake?.();
    this.transport?.stop();
  }

  /** Nudge the push loop to drain right now. */
  kick() {
    this.pushWake?.();
  }

  // ---------------------------------------------------------------------
  // Upstream: drain local outbox → remote
  // ---------------------------------------------------------------------
  private async pushLoop() {
    while (!this.stopped) {
      try {
        const drainedAll = await this.pushOnce();
        if (!drainedAll) continue; // more pending → loop immediately
        await this.patchOnline(true);
      } catch (err: any) {
        if (this.stopped) break;
        await this.patchOnline(false, `push: ${err?.message ?? err}`);
        await this.sleep(this.cfg.reconnectMs);
        continue;
      }
      // The wait is now a safety net rather than the mechanism: a local write
      // wakes this through the database notification long before it elapses.
      await this.waitForWork(this.cfg.pushIntervalMs);
    }
  }

  /** Returns true when the outbox is now empty (nothing more to push). */
  private async pushOnce(): Promise<boolean> {
    const batch = await this.engine.pendingBatch();
    if (batch.length === 0) return true;
    if (!this.transport) return true;

    const res = await this.transport.push(this.cfg.selfNode, batch.map(toWire));
    const ackId = BigInt(res.ackId);
    // Mark only through what the peer acknowledged; anything beyond is retried.
    const acked = batch.filter((e) => e.id <= ackId).map((e) => e.id);
    await this.engine.markSynced(acked);
    await this.engine.patchState({
      lastPushedId: acked.length ? acked[acked.length - 1] : undefined,
      lastPushAt: new Date(),
      pendingOutbox: await this.engine.pendingCount(),
    });
    return batch.length < this.cfg.batchSize; // full batch ⇒ probably more
  }

  // ---------------------------------------------------------------------
  // Downstream: peer changes → apply locally
  // ---------------------------------------------------------------------
  private async pullLoop() {
    // HTTP has to ask repeatedly; the socket is told. Both still run a loop,
    // because the socket one is the backstop that repairs a missed push.
    const idleMs = this.transport?.name === 'socket' ? this.cfg.socketCatchUpMs : 0;

    while (!this.stopped) {
      try {
        await this.catchUp();
        await this.patchOnline(true);
      } catch (err: any) {
        if (this.stopped) break;
        await this.patchOnline(false, `pull: ${err?.message ?? err}`);
        await this.sleep(this.cfg.reconnectMs);
        continue;
      }
      if (idleMs) await this.sleep(idleMs);
    }
  }

  /** Fetch and apply everything the peer has after our cursor. */
  private async catchUp(): Promise<void> {
    if (!this.transport) return;
    const cursor = await this.engine.getCursor();
    const res = await this.transport.pull(cursor.toString(), this.cfg.branchId);
    await this.enqueueApply(res);
  }

  /**
   * Apply one delivery, one at a time.
   *
   * Applies must not overlap: two concurrent batches could advance the cursor
   * past changes the other has not written yet, and the gap would never be
   * re-read.
   */
  private enqueueApply(res: PullResponse): Promise<void> {
    this.applying = this.applying.then(() => this.applyIncoming(res)).catch((e) => {
      this.log.warn(`apply: ${e?.message ?? e}`);
    });
    return this.applying;
  }

  private async applyIncoming(res: PullResponse): Promise<void> {
    if (!res?.entries?.length) return;
    const entries = res.entries.map(fromWire);
    const applied = await this.engine.apply(entries);
    // On a partial failure, only advance as far as actually landed, so the
    // rest is re-delivered rather than skipped. But never *rewind*: a batch
    // that fails on its very first entry reports throughId 0 (nothing landed),
    // and moving the cursor to 0 would rewind to the start of history and
    // re-pull everything — hours of already-applied rows. Hold position and
    // retry the same page instead.
    const stalled = applied.error && applied.throughId === 0n;
    const next = applied.error ? applied.throughId : BigInt(res.nextCursor);
    await this.engine.patchState({
      lastPullAt: new Date(),
      ...(stalled ? {} : { lastPulledCursor: next }),
    });
    if (applied.conflicts) this.log.warn(`pull: ${applied.conflicts} conflict(s) logged`);
  }

  // ---------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------
  private async patchOnline(online: boolean, error?: string) {
    await this.engine
      .patchState({
        online,
        lastError: error ?? null,
        ...(online ? { lastOnlineAt: new Date() } : {}),
      })
      .catch(() => undefined);
    if (!online && error) this.log.warn(error);
  }

  private waitForWork(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pushWake = undefined;
        resolve();
      }, ms);
      this.pushWake = () => {
        clearTimeout(timer);
        this.pushWake = undefined;
        resolve();
      };
    });
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((r) => setTimeout(r, ms));
  }

  /** Exposed for tests / manual endpoints. */
  async runOnce(): Promise<{ pushedEmpty: boolean }> {
    const pushedEmpty = await this.pushOnce();
    return { pushedEmpty };
  }
}

// Keep WireEntry referenced for downstream type-only consumers.
export type { WireEntry };

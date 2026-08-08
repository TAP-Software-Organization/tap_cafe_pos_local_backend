import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { SyncEngineService } from './sync-engine.service';
import { SYNC_CONFIG } from './sync.config';
import type { SyncConfig } from './sync.config';
import { fromWire, toWire } from './sync.types';
import type { PullResponse, PushResponse, WireEntry } from './sync.types';

/**
 * The outbound sync client that runs on the local backend. It dials out to the
 * remote (the cafe box is behind NAT, remote can't reach in) and keeps two
 * loops alive for as long as the process lives:
 *
 *   - push: drains the local outbox to the remote the moment there's anything
 *     to send (≈immediate), and just keeps the durable queue when offline.
 *   - pull: long-polls the remote so remote-authored changes arrive instantly.
 *
 * Everything is automatic — no user action triggers a sync. When the link
 * drops, both loops back off and retry; nothing is lost because the outbox is
 * written in the same transaction as each domain write.
 */
@Injectable()
export class SyncClientService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger(SyncClientService.name);
  private stopped = false;
  private pushWake?: () => void;
  private readonly inflight = new Set<AbortController>();

  constructor(
    private readonly engine: SyncEngineService,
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
    this.log.log(`sync client → ${this.cfg.remoteUrl} (node=${this.cfg.selfNode})`);
    void this.pushLoop();
    void this.pullLoop();
  }

  onModuleDestroy() {
    this.stopped = true;
    this.pushWake?.();
    for (const c of this.inflight) c.abort();
  }

  /** Nudge the push loop to drain right now (called after local writes). */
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
      await this.waitForWork(this.cfg.pushIntervalMs);
    }
  }

  /** Returns true when the outbox is now empty (nothing more to push). */
  private async pushOnce(): Promise<boolean> {
    const batch = await this.engine.pendingBatch();
    if (batch.length === 0) return true;
    const res = await this.http<PushResponse>('POST', '/sync/push', {
      node: this.cfg.selfNode,
      entries: batch.map(toWire),
    });
    const ackId = BigInt(res.ackId);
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
  // Downstream: long-poll remote → apply locally
  // ---------------------------------------------------------------------
  private async pullLoop() {
    while (!this.stopped) {
      try {
        const cursor = await this.engine.getCursor();
        const branchParam = this.cfg.branchId ? `&branch=${encodeURIComponent(this.cfg.branchId)}` : '';
        const res = await this.http<PullResponse>(
          'GET',
          `/sync/pull?since=${cursor}&wait=${this.cfg.longPollSeconds}${branchParam}`,
        );
        await this.patchOnline(true);
        if (res.entries.length > 0) {
          const entries = res.entries.map(fromWire);
          const applied = await this.engine.apply(entries);
          const next = applied.error ? applied.throughId : BigInt(res.nextCursor);
          await this.engine.patchState({
            lastPulledCursor: next,
            lastPullAt: new Date(),
          });
          if (applied.conflicts) this.log.warn(`pull: ${applied.conflicts} conflict(s) logged`);
        }
      } catch (err: any) {
        if (this.stopped) break;
        await this.patchOnline(false, `pull: ${err?.message ?? err}`);
        await this.sleep(this.cfg.reconnectMs);
      }
    }
  }

  // ---------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------
  private async http<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    const controller = new AbortController();
    this.inflight.add(controller);
    const timeoutMs = (this.cfg.longPollSeconds + 10) * 1000;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const resp = await fetch(`${this.cfg.remoteUrl}${path}`, {
        method,
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.cfg.branchToken}`,
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
      if (!resp.ok) throw new Error(`${resp.status} ${resp.statusText}`);
      return (await resp.json()) as T;
    } finally {
      clearTimeout(timer);
      this.inflight.delete(controller);
    }
  }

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

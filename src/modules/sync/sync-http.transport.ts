import { Logger } from '@nestjs/common';
import type { SyncConfig } from './sync.config';
import type { SyncTransport } from './sync-transport';
import type { HealthReport, PullResponse, PushResponse, WireEntry } from './sync.types';

/**
 * The original transport: POST to push, long-poll to pull.
 *
 * Kept because it is the one that survives hostile networks. Some captive
 * portals and older proxies break WebSocket upgrades while passing ordinary
 * POSTs, and a cafe that cannot sync is a cafe whose owner sees stale numbers.
 * Socket.IO negotiates its own fallback, but this remains available outright
 * via SYNC_TRANSPORT=http.
 */
export class HttpSyncTransport implements SyncTransport {
  readonly name = 'http' as const;
  private readonly log = new Logger(HttpSyncTransport.name);
  private readonly inflight = new Set<AbortController>();
  private stopped = false;
  private ok = false;

  constructor(private readonly cfg: SyncConfig) {}

  async start(): Promise<void> {
    this.stopped = false;
  }

  stop(): void {
    this.stopped = true;
    for (const c of this.inflight) c.abort();
    this.inflight.clear();
  }

  connected(): boolean {
    return this.ok;
  }

  async push(node: string, entries: WireEntry[]): Promise<PushResponse> {
    return this.http<PushResponse>('POST', '/sync/push', { node, entries });
  }

  async pull(since: string, branchId?: string): Promise<PullResponse> {
    const branch = branchId ? `&branch=${encodeURIComponent(branchId)}` : '';
    return this.http<PullResponse>(
      'GET',
      `/sync/pull?since=${since}&wait=${this.cfg.longPollSeconds}${branch}`,
    );
  }

  async fetchRow(table: string, id: string, branchId?: string): Promise<WireEntry | null> {
    const branch = branchId ? `&branch=${encodeURIComponent(branchId)}` : '';
    const res = await this.http<{ entry: WireEntry | null }>(
      'GET',
      `/sync/rows?table=${encodeURIComponent(table)}&id=${encodeURIComponent(id)}${branch}`,
    );
    return res?.entry ?? null;
  }

  async sendHealth(report: HealthReport): Promise<void> {
    await this.http<{ ok?: boolean }>('POST', '/sync/health', report);
  }

  /** HTTP is strictly request/response — the peer never initiates. */
  onChanges(): void {}
  onReconnect(): void {}

  private async http<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    const controller = new AbortController();
    this.inflight.add(controller);
    // Outlive the server's long-poll window, or every pull would abort itself.
    const timer = setTimeout(() => controller.abort(), (this.cfg.longPollSeconds + 10) * 1000);
    try {
      const resp = await fetch(`${this.cfg.remoteUrl}${path}`, {
        method,
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.cfg.branchToken}`,
          // Who is asking. The socket says this once, in its handshake; HTTP
          // has no handshake to say it in, so every request carries it. A box
          // the server cannot name is served only the server's own rows —
          // never another box's — so leaving this off quietly costs a box on
          // this transport everything its neighbours wrote.
          'x-sync-node': this.cfg.selfNode,
          ...(this.cfg.schema ? { 'x-sync-schema': this.cfg.schema } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
      if (!resp.ok) {
        this.ok = false;
        throw new Error(`${resp.status} ${resp.statusText}`);
      }
      this.ok = true;
      return (await resp.json()) as T;
    } catch (e) {
      this.ok = false;
      throw e;
    } finally {
      clearTimeout(timer);
      this.inflight.delete(controller);
    }
  }
}

import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { Client } from 'pg';
import { detached } from '../../common/detached';

/**
 * Listens for the `sync_outbox` notification the capture trigger already fires,
 * and turns it into a callback.
 *
 * The trigger has always emitted `pg_notify('sync_outbox', <node>)` on every
 * captured write; nothing consumed it, so both directions fell back to timers —
 * the client drained on an interval and the server long-poll busy-waited every
 * 400ms per connection. Consuming it makes replication event-driven, and keeps
 * the property that made a DB trigger the right place to capture in the first
 * place: a write from a script, a migration or psql wakes the loop exactly like
 * a write from the app, because none of them can avoid the trigger.
 *
 * This needs its own connection. A LISTEN occupies the session for as long as
 * it is registered, and Prisma's pool would hand that connection to a query.
 */
@Injectable()
export class SyncNotifyService implements OnModuleDestroy {
  private readonly log = new Logger(SyncNotifyService.name);
  private client?: Client;
  private handlers: ((node: string) => void)[] = [];
  private stopped = false;
  private retryMs = 1000;

  /**
   * Begin listening. Failure is not fatal: replication still works off its
   * timers, just less promptly, so a database that refuses LISTEN degrades
   * rather than taking sync down.
   */
  async start(connectionString?: string): Promise<boolean> {
    const url = connectionString ?? process.env.DATABASE_URL;
    if (!url) {
      this.log.warn('no DATABASE_URL — sync will fall back to interval draining');
      return false;
    }
    this.stopped = false;
    return this.connect(url);
  }

  private async connect(url: string): Promise<boolean> {
    if (this.stopped) return false;
    try {
      const client = new Client({ connectionString: url });
      client.on('notification', (msg) => {
        const node = msg.payload ?? '';
        for (const h of this.handlers) {
          try {
            h(node);
          } catch (e: any) {
            this.log.warn(`notify handler: ${e?.message ?? e}`);
          }
        }
      });
      // A dropped LISTEN is silent — the socket just stops delivering — so
      // reconnect rather than waiting for a query to notice.
      client.on('error', (e) => {
        this.log.warn(`listen connection: ${e.message}`);
        detached(this.log, 'notify reconnect', this.reconnect(url));
      });
      client.on('end', () => detached(this.log, 'notify reconnect', this.reconnect(url)));

      await client.connect();
      await client.query('LISTEN sync_outbox');
      this.client = client;
      this.retryMs = 1000;
      this.log.log('listening for sync_outbox notifications');
      return true;
    } catch (e: any) {
      this.log.warn(`could not listen: ${e?.message ?? e}`);
      detached(this.log, 'notify reconnect', this.reconnect(url));
      return false;
    }
  }

  private async reconnect(url: string) {
    if (this.stopped || !this.client) return;
    this.client = undefined;
    const wait = this.retryMs;
    this.retryMs = Math.min(30000, this.retryMs * 2);
    setTimeout(() => detached(this.log, 'notify connect', this.connect(url)), wait);
  }

  /** Called with the node label that authored the write. */
  on(handler: (node: string) => void): void {
    this.handlers.push(handler);
  }

  async onModuleDestroy() {
    this.stopped = true;
    this.handlers = [];
    const c = this.client;
    this.client = undefined;
    await c?.end().catch(() => undefined);
  }
}

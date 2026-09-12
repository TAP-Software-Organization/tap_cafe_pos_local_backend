import { Inject, Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service';
import { SYNC_CONFIG } from './sync.config';
import type { SyncConfig } from './sync.config';
import type { ApplyResult, OutboxEntry, SyncStatus } from './sync.types';

type Tx = Prisma.TransactionClient;

/**
 * Transport-agnostic core of the sync engine. Reads/writes the outbox and
 * applies peer changes with last-write-wins + conflict logging. Both the
 * client loops (local) and the server endpoints (remote) drive this same
 * service, so the two sides can never diverge on apply semantics.
 */
@Injectable()
export class SyncEngineService {
  private readonly log = new Logger(SyncEngineService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Inject(SYNC_CONFIG) private readonly cfg: SyncConfig,
  ) {}

  get selfNode() {
    return this.cfg.selfNode;
  }

  // ---------------------------------------------------------------------
  // Outbox reads (our own authored changes)
  // ---------------------------------------------------------------------

  /** Unsynced changes this node authored, oldest first — the push queue. */
  async pendingBatch(limit = this.cfg.batchSize): Promise<OutboxEntry[]> {
    const rows = await this.prisma.$queryRawUnsafe<any[]>(
      `SELECT id, table_name, row_pk, op, payload, row_version, origin, occurred_at
         FROM sync_outbox
        WHERE origin = $1 AND synced_at IS NULL
        ORDER BY id ASC
        LIMIT $2`,
      this.selfNode,
      limit,
    );
    return rows.map(this.mapRow);
  }

  /**
   * Changes this node authored after `sinceId`, oldest first — the pull feed.
   *
   * When `branchId` is given, only rows belonging to that branch are served.
   * The branch is resolved at capture time (sync_row_branch) rather than read
   * off the payload, because 21 of the 34 syncable tables have no branch_id of
   * their own and most of them are children — an order_item or a
   * promotion_target belongs to whichever branch owns its parent. Serving those
   * to every cafe is not merely noisy: the row references a parent the cafe
   * does not have, the foreign key fails, and its queue stops behind it.
   *
   * Rows that resolve to no branch are genuinely shared (permissions, roles,
   * tenants) and still go everywhere, as do DELETEs, which carry no payload — a
   * DELETE for a row the peer never had is a harmless no-op.
   */
  async serve(
    sinceId: bigint,
    limit = this.cfg.batchSize,
    branchId?: string,
  ): Promise<OutboxEntry[]> {
    const rows = await this.prisma.$queryRawUnsafe<any[]>(
      `SELECT id, table_name, row_pk, op, payload, row_version, origin, occurred_at
         FROM sync_outbox
        WHERE origin = $1 AND id > $2
          AND ($4::text IS NULL
               OR payload IS NULL
               OR branch_id IS NULL
               OR branch_id = $4::uuid)
        ORDER BY id ASC
        LIMIT $3`,
      this.selfNode,
      sinceId,
      limit,
      branchId ?? null,
    );
    return rows.map(this.mapRow);
  }

  async markSynced(ids: bigint[]): Promise<void> {
    if (ids.length === 0) return;
    await this.prisma.$executeRawUnsafe(
      `UPDATE sync_outbox SET synced_at = now() WHERE id = ANY($1::bigint[])`,
      ids,
    );
  }

  async pendingCount(): Promise<number> {
    const r = await this.prisma.$queryRawUnsafe<any[]>(
      `SELECT count(*)::int AS n FROM sync_outbox WHERE origin = $1 AND synced_at IS NULL`,
      this.selfNode,
    );
    return r[0]?.n ?? 0;
  }

  // ---------------------------------------------------------------------
  // Applying a peer's changes (last-write-wins + conflict log)
  // ---------------------------------------------------------------------

  /**
   * Apply a batch of incoming entries in order. Stops at the first entry that
   * errors so ordering (and thus FK integrity) is preserved and it is retried
   * next round. Returns how far it got so the caller can advance its cursor.
   */
  /// Called after a batch lands, with the entries that actually changed
  /// something here.
  ///
  /// A row applied from the peer is invisible to everything else in this
  /// process: the capture trigger deliberately stays silent for it — writing
  /// to the outbox would send the change straight back — so nothing downstream
  /// ever hears that an order arrived. This is the one place that knows, and
  /// it stays domain-neutral: it says which rows changed, and whoever cares
  /// about orders decides what that means.
  onApplied(handler: (entries: OutboxEntry[]) => void): void {
    this.appliedHandlers.push(handler);
  }

  private readonly appliedHandlers: ((entries: OutboxEntry[]) => void)[] = [];

  async apply(entries: OutboxEntry[], peerNode = this.cfg.peerNode): Promise<ApplyResult> {
    let applied = 0;
    let conflicts = 0;
    let throughId = 0n;
    const landed: OutboxEntry[] = [];
    for (const e of entries) {
      try {
        const res = await this.applyOne(e, peerNode);
        if (res === 'applied') {
          applied++;
          landed.push(e);
        } else if (res === 'conflict') conflicts++;
        throughId = e.id;
      } catch (err: any) {
        this.log.error(`apply failed at entry ${e.id} (${e.tableName}): ${err?.message}`);
        this.announce(landed);
        return { applied, conflicts, throughId, error: err?.message ?? String(err) };
      }
    }
    this.announce(landed);
    return { applied, conflicts, throughId };
  }

  /// Handlers must never fail a batch: replication is the job here, and
  /// telling a screen about it is a courtesy on top.
  private announce(landed: OutboxEntry[]): void {
    if (landed.length === 0) return;
    for (const handler of this.appliedHandlers) {
      try {
        handler(landed);
      } catch (err: any) {
        this.log.warn(`applied handler threw: ${err?.message ?? err}`);
      }
    }
  }

  private async applyOne(
    e: OutboxEntry,
    peerNode: string,
  ): Promise<'applied' | 'conflict' | 'skipped'> {
    return this.prisma.$transaction(async (tx) => {
      const state = await tx.$queryRawUnsafe<any[]>(
        `SELECT updated_at, origin FROM sync_row_state WHERE table_name = $1 AND row_pk = $2`,
        e.tableName,
        e.rowPk,
      );
      const s = state[0];

      if (s) {
        const localUpdated = new Date(s.updated_at).getTime();
        const incoming = e.occurredAt.getTime();

        if (incoming > localUpdated) {
          // Incoming is newer → it wins. (If it overwrites a local edit that's
          // normal LWW; the superseded value stays recoverable in our own
          // outbox history.)
          await this.write(tx, e, peerNode);
          return 'applied';
        }
        // Incoming is older-or-equal.
        if (s.origin === this.selfNode) {
          // We have a newer LOCAL edit to the same row → genuine collision,
          // local wins, never drop the loser silently.
          await this.logConflict(tx, e, 'local-newer', new Date(s.updated_at));
          return 'conflict';
        }
        // Older/equal duplicate of a peer change we already have → idempotent skip.
        return 'skipped';
      }

      await this.write(tx, e, peerNode);
      return 'applied';
    });
  }

  /** Perform the actual domain write, tagged as originating from the peer so
   *  the capture trigger does not echo it back. */
  private async write(tx: Tx, e: OutboxEntry, peerNode: string): Promise<void> {
    await tx.$executeRawUnsafe(`SELECT set_config('sync.origin', $1, true)`, peerNode);
    await tx.$executeRawUnsafe(
      `SELECT set_config('sync.updated_at', $1, true)`,
      e.occurredAt.toISOString(),
    );
    if (e.op === 'DELETE') {
      await tx.$executeRawUnsafe(`SELECT sync_apply_delete($1, $2::jsonb)`, e.tableName, e.rowPk);
    } else {
      await tx.$executeRawUnsafe(
        `SELECT sync_apply_upsert($1, $2::jsonb)`,
        e.tableName,
        JSON.stringify(e.payload ?? {}),
      );
    }
  }

  private async logConflict(
    tx: Tx,
    e: OutboxEntry,
    reason: string,
    winningUpdatedAt: Date,
  ): Promise<void> {
    await tx.$executeRawUnsafe(
      `INSERT INTO sync_conflicts
         (table_name, row_pk, losing_origin, losing_op, losing_payload, losing_updated_at, winning_updated_at, note)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6::timestamptz, $7::timestamptz, $8)`,
      e.tableName,
      e.rowPk,
      e.origin,
      e.op,
      e.payload ? JSON.stringify(e.payload) : null,
      e.occurredAt.toISOString(),
      winningUpdatedAt.toISOString(),
      `${reason}: kept local, dropped incoming ${e.op}`,
    );
  }

  // ---------------------------------------------------------------------
  // Bootstrap + status
  // ---------------------------------------------------------------------

  /** Enqueue every existing row of syncable tables not yet tracked (initial
   *  full sync of a pre-populated database). Returns rows enqueued. */
  async bootstrap(): Promise<number> {
    const r = await this.prisma.$queryRawUnsafe<any[]>(`SELECT sync_bootstrap() AS n`);
    const n = Number(r[0]?.n ?? 0);
    if (n > 0) this.log.log(`bootstrap: enqueued ${n} existing rows for initial sync`);
    return n;
  }

  /**
   * Wipe all local business data and reset the pull cursor so the next
   * connection re-fetches a freshly provisioned branch from zero. Sync
   * bookkeeping is cleared too — TRUNCATE does not fire the row-capture
   * trigger, so nothing is queued back to the remote as deletes.
   */
  async resetForProvision(): Promise<void> {
    const rows = await this.prisma.$queryRawUnsafe<{ tablename: string }[]>(
      `SELECT tablename FROM pg_tables WHERE schemaname = 'public'
         AND tablename <> '_prisma_migrations'
         AND tablename NOT LIKE 'sync_%'`,
    );
    const tables = rows.map((r) => `"${r.tablename}"`).join(', ');
    if (tables) await this.prisma.$executeRawUnsafe(`TRUNCATE ${tables} RESTART IDENTITY CASCADE`);
    await this.prisma.$executeRawUnsafe(`TRUNCATE sync_outbox, sync_row_state, sync_conflicts RESTART IDENTITY`);
    await this.prisma.$executeRawUnsafe(
      `UPDATE sync_state SET last_pulled_cursor = 0, last_pushed_id = 0, last_error = NULL, updated_at = now() WHERE id = 'singleton'`,
    );
    this.log.warn('sync: local data wiped and cursor reset for re-provision');
  }

  /**
   * Load a branch snapshot from the remote in one shot — the fast, consistent
   * alternative to replaying the whole change-log from cursor 0. Runs in a
   * single transaction under `session_replication_role = replica` so foreign
   * keys and the capture trigger are off: rows load in any order without FK
   * jams and nothing echoes back to the remote as local writes. Each row is
   * also recorded in sync_row_state (origin 'remote') so a later bootstrap
   * won't mistake snapshot data for local-authored rows and push it back.
   * Finally the pull cursor is set to the snapshot's, so live sync resumes from
   * there. Expects an already-reset (empty) database.
   */
  async applySnapshot(snap: { cursor: string; tables: { name: string; rows: unknown[] }[] }): Promise<number> {
    let total = 0;
    await this.prisma.$transaction(
      async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL session_replication_role = replica`);
        for (const t of snap.tables) {
          if (!/^[a-z_]+$/.test(t.name)) continue; // only our own table names
          const rows = t.rows ?? [];
          if (rows.length === 0) continue;
          const json = JSON.stringify(rows);
          await tx.$executeRawUnsafe(
            `INSERT INTO "${t.name}" SELECT * FROM jsonb_populate_recordset(NULL::"${t.name}", $1::jsonb)`,
            json,
          );
          await tx.$executeRawUnsafe(
            `INSERT INTO sync_row_state(table_name, row_pk, row_version, updated_at, origin)
               SELECT $2, sync_pick(elem, sync_pk_cols($2)), 1, now(), 'remote'
               FROM jsonb_array_elements($1::jsonb) elem
             ON CONFLICT (table_name, row_pk) DO NOTHING`,
            json,
            t.name,
          );
          total += rows.length;
        }
        await tx.$executeRawUnsafe(
          `UPDATE sync_state SET last_pulled_cursor = $1::bigint, last_pushed_id = 0,
                 last_error = NULL, updated_at = now() WHERE id = 'singleton'`,
          String(snap.cursor),
        );
      },
      { timeout: 180_000 },
    );
    this.log.warn(`sync: applied snapshot — ${total} rows across ${snap.tables.length} tables, cursor=${snap.cursor}`);
    return total;
  }

  async getStatus(): Promise<SyncStatus> {
    const [state] = await this.prisma.$queryRawUnsafe<any[]>(`SELECT * FROM sync_state WHERE id = 'singleton'`);
    const pending = await this.pendingCount();
    const [{ n: conflicts }] = await this.prisma.$queryRawUnsafe<any[]>(
      `SELECT count(*)::int AS n FROM sync_conflicts`,
    );
    return {
      node: this.cfg.selfNode,
      peer: this.cfg.peerNode,
      role: this.cfg.role,
      enabled: this.cfg.enabled,
      online: state?.online ?? false,
      pendingOutbox: pending,
      lastPulledCursor: String(state?.last_pulled_cursor ?? 0),
      lastPushedId: String(state?.last_pushed_id ?? 0),
      lastOnlineAt: state?.last_online_at ?? null,
      lastPushAt: state?.last_push_at ?? null,
      lastPullAt: state?.last_pull_at ?? null,
      lastError: state?.last_error ?? null,
      conflicts,
    };
  }

  async getCursor(): Promise<bigint> {
    const [state] = await this.prisma.$queryRawUnsafe<any[]>(
      `SELECT last_pulled_cursor FROM sync_state WHERE id = 'singleton'`,
    );
    return BigInt(state?.last_pulled_cursor ?? 0);
  }

  async patchState(patch: Record<string, unknown>): Promise<void> {
    const keys = Object.keys(patch).filter((k) => patch[k] !== undefined);
    if (keys.length === 0) return;
    const sets = keys.map((k, i) => `"${this.col(k)}" = $${i + 1}`).join(', ');
    const values = keys.map((k) => patch[k]);
    await this.prisma.$executeRawUnsafe(
      `UPDATE sync_state SET ${sets}, updated_at = now() WHERE id = 'singleton'`,
      ...values,
    );
  }

  // camelCase → snake_case for the small, fixed set of sync_state columns.
  private col(k: string): string {
    return k.replace(/[A-Z]/g, (m) => '_' + m.toLowerCase());
  }

  private mapRow = (r: any): OutboxEntry => ({
    id: BigInt(r.id),
    tableName: r.table_name,
    rowPk: r.row_pk,
    op: r.op,
    payload: r.payload,
    rowVersion: r.row_version,
    origin: r.origin,
    occurredAt: new Date(r.occurred_at),
  });
}

import { Inject, Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { readdir } from 'fs/promises';
import { join } from 'path';
import { PrismaService } from '../../common/prisma/prisma.service';
import { migrationWatermark } from './migration-watermark';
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
        // One row whose foreign key points at a parent we don't have — and may
        // never get, e.g. an order referencing an app_customer that isn't yet
        // in our sync set — would otherwise freeze the whole queue behind it
        // forever. If the offending reference is a NULLABLE column, apply the
        // row with that column nulled and log the drop, so the feed keeps
        // moving; the link re-heals if the parent later arrives. A NOT NULL
        // reference still blocks: that is a real ordering/integrity problem
        // worth surfacing rather than papering over.
        // A number the server handed out that this box has already used.
        // Renumbering costs the order its number and nothing else; jamming
        // costs the cafe every row behind it.
        const renumbered = await this.applyRenumberedOrder(e, peerNode, err).catch(
          () => false,
        );
        if (renumbered) {
          applied++;
          conflicts++;
          landed.push(e);
          throughId = e.id;
          continue;
        }

        const salvaged = await this.applyWithNulledFk(e, peerNode, err).catch(() => false);
        if (salvaged) {
          applied++;
          conflicts++;
          landed.push(e);
          throughId = e.id;
          continue;
        }
        this.log.error(`apply failed at entry ${e.id} (${e.tableName}): ${err?.message}`);
        this.announce(landed);
        return { applied, conflicts, throughId, error: err?.message ?? String(err) };
      }
    }
    this.announce(landed);
    return { applied, conflicts, throughId };
  }

  /**
   * Recover from an order arriving with a number this shift has already given
   * out (23505 on `orders_shift_order_number`).
   *
   * The number is the box's own idea, not the server's: the server has no
   * per-shift counter and no such rule, so it is free to send two orders that
   * cannot both be numbered 5 here. Before this, apply stopped on the first
   * one and the cafe's entire feed stopped behind it — orders, payments,
   * menu, everything — until someone cleaned the server by hand. That is what
   * happened at Mado.
   *
   * So the incoming order takes the next free number in that shift instead.
   * It loses a number it was only ever given by accident; refusing it would
   * lose the order, and jamming loses the cafe.
   *
   * The new number is then written a second time as a *local* change, which
   * is the only way it reaches the server: the first write carries the peer's
   * origin, and the capture trigger deliberately does not re-emit what the
   * peer just sent. Without it the two sides would disagree about the number
   * forever, and the server would keep sending the old one.
   */
  private async applyRenumberedOrder(
    e: OutboxEntry,
    peerNode: string,
    err: any,
  ): Promise<boolean> {
    if (e.tableName !== 'orders' || e.op === 'DELETE' || !e.payload) return false;
    // Postgres names the index; Prisma's raw error often reports only the
    // columns ("Key (shift_id, order_number)=(…) already exists"). Both forms
    // mean the same clash, and matching one of them only would make this
    // depend on which layer happened to report it.
    const message: string = err?.meta?.message ?? err?.message ?? '';
    const clash =
      /orders_shift_order_number/.test(message) ||
      /\(shift_id,\s*order_number\)/.test(message);
    if (!clash) return false;

    const payload = e.payload as Record<string, unknown>;
    const shiftId = payload['shift_id'];
    const orderId = payload['id'];
    const was = payload['order_number'];
    if (typeof shiftId !== 'string' || typeof orderId !== 'string') return false;

    const next = await this.nextOrderNumberForShift(shiftId);

    await this.prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(
        `INSERT INTO sync_conflicts
           (table_name, row_pk, losing_origin, losing_op, losing_payload, losing_updated_at, winning_updated_at, note)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6::timestamptz, $6::timestamptz, $7)`,
        e.tableName,
        e.rowPk,
        e.origin,
        e.op,
        JSON.stringify(e.payload),
        e.occurredAt.toISOString(),
        `renumbered: order_number ${String(was)} was taken in this shift, used ${next}`,
      );

      await this.write(tx, { ...e, payload: { ...payload, order_number: next } }, peerNode);

      // The shift's counter has to move too, or the next order opened at the
      // till takes the number this one just claimed and lands right back here.
      await tx.$executeRawUnsafe(
        `UPDATE shifts SET last_order_number = GREATEST(last_order_number, $2)
          WHERE id = $1::uuid`,
        shiftId,
        next,
      );

      // Written again as ours, so the capture trigger queues it for the
      // server. Same value, on purpose: the point is the outbox entry, not
      // the column.
      //
      // The settings `write()` left behind are transaction-local and still in
      // force here, so without clearing them this second write would look
      // like the peer's too — and be dropped on the floor exactly like the
      // first. Empty, not unset: the capture function reads `nullif(…, '')`
      // and falls back to this node.
      await tx.$executeRawUnsafe(`SELECT set_config('sync.origin', '', true)`);
      await tx.$executeRawUnsafe(`SELECT set_config('sync.updated_at', '', true)`);
      await tx.$executeRawUnsafe(
        `UPDATE orders SET order_number = $2 WHERE id = $1::uuid`,
        orderId,
        next,
      );
    });

    this.log.warn(
      `apply: order ${orderId} arrived as #${String(was)}, already used in shift ${shiftId}; renumbered to #${next}`,
    );
    return true;
  }

  /// The first number free in a shift, respecting both what has been handed
  /// out and the counter — they can disagree after a clash, and taking only
  /// one of them hands out a number that is already on an order.
  private async nextOrderNumberForShift(shiftId: string): Promise<number> {
    const [row] = await this.prisma.$queryRawUnsafe<{ next: number }[]>(
      // Cast once, explicitly: the payload carries ids as text and these
      // columns are uuid, which Postgres will not compare for you.
      `SELECT GREATEST(
                COALESCE((SELECT MAX(order_number) FROM orders WHERE shift_id = $1::uuid), 0),
                COALESCE((SELECT last_order_number FROM shifts WHERE id = $1::uuid), 0)
              ) + 1 AS next`,
      shiftId,
    );
    return Number(row?.next ?? 1);
  }

  /**
   * Recover from a foreign-key violation on apply by nulling the offending
   * reference, when — and only when — that column is nullable. Returns true if
   * the row was salvaged and written (with a sync_conflicts note recording what
   * was dropped), false if it cannot be salvaged (not an FK error, a NOT NULL
   * reference, a DELETE, or no payload), in which case the caller blocks the
   * batch as before.
   */
  private async applyWithNulledFk(e: OutboxEntry, peerNode: string, err: any): Promise<boolean> {
    if (e.op === 'DELETE' || !e.payload) return false;
    const message: string = err?.meta?.message ?? err?.message ?? '';
    // Postgres reports FK violations as SQLSTATE 23503, naming the constraint.
    const m = /foreign key constraint "([^"]+)"/i.exec(message);
    if (!m) return false;
    const constraint = m[1];

    // Which column(s) does this constraint cover, and are they all nullable?
    const cols = await this.prisma.$queryRawUnsafe<{ attname: string; attnotnull: boolean }[]>(
      `SELECT a.attname, a.attnotnull
         FROM pg_constraint c
         JOIN unnest(c.conkey) WITH ORDINALITY k(attnum, ord) ON true
         JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum
        WHERE c.conname = $1 AND c.contype = 'f' AND c.conrelid = $2::regclass`,
      constraint,
      e.tableName,
    );
    if (cols.length === 0 || cols.some((c) => c.attnotnull)) return false;

    // Outbox payload keys are raw DB column names, so this matches attname.
    const patched: Record<string, unknown> = { ...e.payload };
    const nulled = cols.map((c) => c.attname);
    for (const name of nulled) patched[name] = null;

    await this.prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(
        `INSERT INTO sync_conflicts
           (table_name, row_pk, losing_origin, losing_op, losing_payload, losing_updated_at, winning_updated_at, note)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6::timestamptz, $6::timestamptz, $7)`,
        e.tableName,
        e.rowPk,
        e.origin,
        e.op,
        JSON.stringify(e.payload),
        e.occurredAt.toISOString(),
        `unresolved-fk ${constraint}: applied with ${nulled.join(', ')}=NULL (parent missing)`,
      );
      await this.write(tx, { ...e, payload: patched }, peerNode);
    });
    this.log.warn(
      `apply: entry ${e.id} (${e.tableName}) had unresolved FK ${constraint}; applied with ${nulled.join(', ')}=NULL`,
    );
    return true;
  }

  /// How far this database is migrated — what the remote needs to know to send
  /// rows this box can apply (it strips columns added later).
  ///
  /// Not the newest applied name: see {@link migrationWatermark} for why that
  /// one jams apply with the 42703 this header exists to avoid.
  async latestMigration(): Promise<string | null> {
    try {
      const rows = await this.prisma.$queryRawUnsafe<{ name: string }[]>(
        `SELECT migration_name AS name FROM _prisma_migrations
          WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL`,
      );
      const watermark = migrationWatermark({
        applied: rows.map((r) => r.name),
        expected: await this.shippedMigrations(),
      });
      if (!watermark) {
        // Without the header the remote treats this box as un-migrated and
        // holds every new column back. That looks exactly like a box where the
        // new features simply never arrive, so it is said out loud here rather
        // than discovered later in someone else's bug report.
        this.log.warn(
          'cannot tell the remote how far this box is migrated; it will be sent no new columns',
        );
      }
      return watermark;
    } catch (e: any) {
      this.log.warn(`could not read this box's migration state: ${e?.message ?? e}`);
      return null;
    }
  }

  /// The migrations this build ships, which is what a hole is measured against.
  /// Empty when the folder is not there to read — {@link migrationWatermark}
  /// then refuses to guess.
  private async shippedMigrations(): Promise<string[]> {
    const dir = join(process.cwd(), 'prisma', 'migrations');
    try {
      const entries = await readdir(dir, { withFileTypes: true });
      return entries.filter((e) => e.isDirectory()).map((e) => e.name);
    } catch (e: any) {
      this.log.warn(`no migration folder at ${dir}: ${e?.message ?? e}`);
      return [];
    }
  }

  /**
   * Whether this DB role may switch to `session_replication_role = replica`,
   * which {@link applySnapshot} needs to load a provisioning snapshot with
   * foreign keys and the capture trigger off. A superuser has it; a plain role
   * needs `GRANT SET ON PARAMETER session_replication_role TO <role>` (PG 15+).
   * Probed by trying it inside a transaction that is immediately rolled back.
   */
  async canReplicate(): Promise<boolean> {
    try {
      await this.prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL session_replication_role = replica`);
      });
      return true;
    } catch {
      return false;
    }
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

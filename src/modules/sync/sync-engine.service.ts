import { untouchedGenerated } from '../accounting/recurring';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { readdir } from 'fs/promises';
import { join } from 'path';
import { PrismaService } from '../../common/prisma/prisma.service';
import { appVersion } from '../../common/app-version';
import { migrationWatermark } from './migration-watermark';
import { SYNC_CONFIG } from './sync.config';
import type { SyncConfig } from './sync.config';
import type { ApplyResult, HealthReport, OutboxEntry, SyncStatus } from './sync.types';

type Tx = Prisma.TransactionClient;

/// Rewrites a peer's row on its way in, inside the apply transaction. Gets the
/// row as the peer sent it and returns the row to write.
export type ApplyGuard = (
  tx: Prisma.TransactionClient,
  payload: Record<string, unknown>,
) => Promise<Record<string, unknown>>;


/// What every box was called before boxes had names of their own.
const LEGACY_NODE = 'local';

/// Postgres' own five-character error code, which Prisma carries in `meta`
/// for a raw query and spells into the message otherwise.
function sqlState(err: any): string {
  const fromMeta = err?.meta?.code;
  if (typeof fromMeta === 'string') return fromMeta;
  return /Code: `(\d{5})`/.exec(String(err?.message ?? ''))?.[1] ?? '';
}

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
        WHERE origin = ANY($1) AND synced_at IS NULL
        ORDER BY id ASC
        LIMIT $2`,
      this.ourNames(),
      limit,
    );
    return rows.map(this.mapRow);
  }

  /**
   * Every name a row this box wrote might be carrying.
   *
   * The capture trigger reads `sync.node` out of the database, and
   * `ALTER DATABASE` only reaches sessions opened after it — a connection the
   * pool already held keeps stamping the old name until it is recycled.
   * Measured, not assumed: adopting a name at runtime and immediately reading
   * the setting back gives the old one, because the read lands on a different
   * connection.
   *
   * The rename in {@link adoptNodeIdentity} tidies history at every startup.
   * This is what makes the gap harmless in between: a row stamped `local` by a
   * connection that had not heard the news is still this box's row, and must
   * still be pushed. Without it that row is invisible to the push loop and the
   * server never hears about it at all.
   *
   * Client only. On the server `local` is a box's name, not its own, and
   * claiming it would push somebody else's rows as its own.
   */
  private ourNames(): string[] {
    return this.cfg.role === 'client' && this.selfNode !== LEGACY_NODE
      ? [this.selfNode, LEGACY_NODE]
      : [this.selfNode];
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
      `SELECT count(*)::int AS n FROM sync_outbox WHERE origin = ANY($1) AND synced_at IS NULL`,
      this.ourNames(),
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

  /// Lets the owner of a table keep columns this box is the authority for
  /// when a peer's whole row replaces the local one.
  ///
  /// Sync is last-write-wins on the whole row, and a peer's copy can be newer
  /// than this box's write and still not contain it — the server touched the
  /// row before the box's change reached it. The guard runs in the same
  /// transaction as the write, so the row never lands without it, and it is
  /// not a local write: nothing is captured and nothing goes back to the peer.
  /// The engine stays domain-neutral; the module that owns the table says
  /// which columns are its own.
  guardApply(tableName: string, guard: ApplyGuard): void {
    const list = this.applyGuards.get(tableName) ?? [];
    list.push(guard);
    this.applyGuards.set(tableName, list);
  }

  private readonly applyGuards = new Map<string, ApplyGuard[]>();

  async apply(entries: OutboxEntry[], peerNode = this.cfg.peerNode): Promise<ApplyResult> {
    let applied = 0;
    let conflicts = 0;
    let parked = 0;
    let throughId = 0n;
    const landed: OutboxEntry[] = [];
    /// Set aside during this very batch. Retrying them at the end of it would
    /// be asking the same question a second apart, and would make `attempts`
    /// count rounds of the loop rather than real chances to land.
    const justParked = new Set<bigint>();
    for (const e of entries) {
      const res = await this.applyWithRecovery(e, peerNode);
      if (res === 'applied') {
        applied++;
        landed.push(e);
      } else if (res === 'salvaged') {
        applied++;
        conflicts++;
        landed.push(e);
      } else if (res === 'conflict') {
        conflicts++;
      } else if (res === 'parked') {
        parked++;
        justParked.add(e.id);
      }
      // The cursor moves on whatever happened: an entry that could not land is
      // parked, not retried in place, because everything behind it in the
      // queue is somebody's order.
      throughId = e.id;
      // A later delivery of the same change is the commonest way a parked
      // entry comes good — but only when this one actually landed. Unparking
      // after parking would throw away what was just set aside.
      if (res !== 'parked') await this.unpark(e.id).catch(() => undefined);
    }
    this.announce(landed);
    // Something set aside earlier may be applicable now — the row it was
    // waiting for could be in the batch that just landed.
    if (await this.hasParked()) {
      await this.retryParked(peerNode, justParked).catch(() => undefined);
    }
    return { applied, conflicts, parked, throughId };
  }

  /**
   * Set aside an entry this box cannot land, and keep the queue moving.
   *
   * Apply used to stop here and retry the same row forever, so one bad row
   * froze a cafe's whole feed — orders, payments, menu — for days. Three times
   * in three months, three different causes: 42703 in September, 23505 on
   * 7 October, 23503 on 8 October. The queue is strictly ordered, so anything
   * behind the stuck row waits with it, and all of it is somebody's order.
   *
   * Nothing is discarded: the whole entry is kept with the error that refused
   * it, and retried after every later batch and on every reconnect. The cost
   * is that this row is out of order with respect to the ones after it, which
   * is the right way round — last-write-wins settles the order when it does
   * land, and a late row beats a stopped cafe.
   */
  private async park(e: OutboxEntry, err: any): Promise<void> {
    const code = sqlState(err);
    const message: string = err?.meta?.message ?? err?.message ?? String(err);
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO sync_parked
         (entry_id, table_name, row_pk, op, payload, row_version, origin, occurred_at,
          error_code, error_message)
       VALUES ($1::bigint, $2, $3, $4, $5::jsonb, $6, $7, $8::timestamptz, $9, $10)
       ON CONFLICT (entry_id) DO UPDATE
         SET attempts = sync_parked.attempts + 1,
             last_seen_at = now(),
             error_code = EXCLUDED.error_code,
             error_message = EXCLUDED.error_message`,
      e.id.toString(),
      e.tableName,
      e.rowPk,
      e.op,
      e.payload ? JSON.stringify(e.payload) : null,
      e.rowVersion,
      e.origin,
      e.occurredAt.toISOString(),
      code || null,
      message,
    );
    this.log.warn(
      `apply: parked entry ${e.id} (${e.tableName}${code ? ', ' + code : ''}): ${message}`,
    );
  }

  /// An entry that has landed is no longer parked. Called for every entry,
  /// because a later delivery of the same change is the commonest way a parked
  /// one comes good.
  private async unpark(entryId: bigint): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `DELETE FROM sync_parked WHERE entry_id = $1::bigint`,
      entryId.toString(),
    );
  }

  /// Cheap enough to ask after every batch; usually false.
  private async hasParked(): Promise<boolean> {
    const [row] = await this.prisma.$queryRawUnsafe<{ n: number }[]>(
      `SELECT count(*)::int AS n FROM sync_parked`,
    );
    return (row?.n ?? 0) > 0;
  }

  /** How many entries are set aside waiting to be retried. */
  async parkedCount(): Promise<number> {
    const [row] = await this.prisma.$queryRawUnsafe<{ n: number }[]>(
      `SELECT count(*)::int AS n FROM sync_parked`,
    );
    return row?.n ?? 0;
  }

  /**
   * Try everything set aside, oldest first.
   *
   * Oldest first because that is the order they were written in: a parent
   * parked before its child gets its turn first, and the child then finds what
   * it needs. Anything still refused simply stays parked with one more attempt
   * against it — this must never throw, because it runs after a batch that has
   * already succeeded.
   */
  async retryParked(peerNode = this.cfg.peerNode, skip = new Set<bigint>()): Promise<number> {
    const rows = await this.prisma.$queryRawUnsafe<any[]>(
      `SELECT entry_id, table_name, row_pk, op, payload, row_version, origin, occurred_at
         FROM sync_parked ORDER BY entry_id ASC LIMIT 200`,
    );
    let landed = 0;
    const freed: OutboxEntry[] = [];
    for (const row of rows) {
      if (skip.has(BigInt(row.entry_id))) continue;
      const entry: OutboxEntry = {
        id: BigInt(row.entry_id),
        tableName: row.table_name,
        rowPk: row.row_pk,
        op: row.op,
        payload: row.payload,
        rowVersion: row.row_version,
        origin: row.origin,
        occurredAt: new Date(row.occurred_at),
      };
      const res = await this.applyWithRecovery(entry, peerNode);
      if (res === 'parked') continue;
      await this.unpark(entry.id);
      landed++;
      if (res === 'applied' || res === 'salvaged') freed.push(entry);
    }
    if (landed) {
      this.log.log(`apply: ${landed} parked entr${landed === 1 ? 'y' : 'ies'} landed on retry`);
      this.announce(freed);
    }
    return landed;
  }

  /**
   * A row whose parent this box has never been sent (23503).
   *
   * This is the 8 October jam: the server made a delivery for an order another
   * box of the same branch had written, and this box had never received the
   * order — because the server only ever served it rows it had authored
   * itself. The child cannot land, and nulling the reference is not available
   * when the column is NOT NULL, as `deliveries.order_id` is.
   *
   * So ask the peer for the parent outright, apply it, then the child. Not an
   * error at all once the row can be fetched.
   *
   * Depth-limited on purpose: a parent can be missing a parent of its own, and
   * one level of that is worth following, while a chain is a sign the peer is
   * serving something stranger than a gap.
   */
  private async applyAfterFetchingParent(
    e: OutboxEntry,
    peerNode: string,
    err: any,
    depth = 0,
  ): Promise<boolean> {
    if (!this.fetchRow || e.op === 'DELETE' || !e.payload || depth > 1) return false;
    const message: string = err?.meta?.message ?? err?.message ?? '';
    const m = /foreign key constraint "([^"]+)"/i.exec(message);
    if (!m) return false;

    const [ref] = await this.prisma.$queryRawUnsafe<
      { child: string; parent: string }[]
    >(
      `SELECT a.attname AS child, confrelid::regclass::text AS parent
         FROM pg_constraint c
         JOIN unnest(c.conkey) WITH ORDINALITY k(attnum, ord) ON true
         JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum
        WHERE c.conname = $1 AND c.contype = 'f' AND c.conrelid = $2::regclass
        ORDER BY k.ord
        LIMIT 1`,
      m[1],
      e.tableName,
    );
    if (!ref) return false;

    const parentId = (e.payload as Record<string, unknown>)[ref.child];
    if (typeof parentId !== 'string') return false;

    const parent = await this.fetchRow(ref.parent, parentId);
    if (!parent) return false;

    // The parent may be missing a parent of its own; let it take the same
    // route, once.
    try {
      await this.applyOne(parent, peerNode);
    } catch (parentErr: any) {
      const rescued = await this.applyAfterFetchingParent(
        parent,
        peerNode,
        parentErr,
        depth + 1,
      ).catch(() => false);
      if (!rescued) return false;
    }

    await this.applyOne(e, peerNode);
    this.log.warn(
      `apply: entry ${e.id} (${e.tableName}) needed ${ref.parent} ${parentId}, which this box had never been sent; fetched both`,
    );
    return true;
  }

  /**
   * How to ask the peer for a row this box is missing.
   *
   * Set by the client, which owns the transport; the engine stays
   * transport-agnostic, which is the whole point of the split. Absent in tests
   * and against a peer with no such endpoint — and then a missing parent
   * simply parks, which is the behaviour this replaces anyway.
   */
  setRowFetcher(fetch: (table: string, id: string) => Promise<OutboxEntry | null>): void {
    this.fetchRow = fetch;
  }

  private fetchRow?: (table: string, id: string) => Promise<OutboxEntry | null>;

  /// One entry, with every recovery this box knows, and parking as the floor.
  ///
  /// Order matters: each salvage below changes the row to make it fit a rule
  /// this box has and the server does not, so the most specific goes first and
  /// the least specific last. Parking is what happens when none of them fits —
  /// it keeps the entry and gives up on this attempt, rather than giving up on
  /// the queue.
  private async applyWithRecovery(
    e: OutboxEntry,
    peerNode: string,
  ): Promise<'applied' | 'conflict' | 'skipped' | 'salvaged' | 'parked'> {
    {
      try {
        return await this.applyOne(e, peerNode);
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
        if (renumbered) return 'salvaged';

        // An order the server put on a table this box already has a live
        // bill on. The box cannot hold two; it can hold the order.
        const detached = await this.applyOrderWithoutTable(e, peerNode, err).catch(
          () => false,
        );
        if (detached) return 'salvaged';

        // A parent this box has not got. Ask the peer for it, apply it, then
        // the child — the commonest cause of all three jams, and not an error
        // at all once the row can be fetched.
        const adopted = await this.applyAfterFetchingParent(e, peerNode, err).catch(
          () => false,
        );
        if (adopted) return 'salvaged';

        const salvaged = await this.applyWithNulledFk(e, peerNode, err).catch(() => false);
        if (salvaged) return 'salvaged';

        await this.park(e, err);
        return 'parked';
      }
    }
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
  /// Two orders that cannot both hold one number in one shift.
  ///
  /// Postgres names the index; Prisma's raw error often reports only the
  /// columns ("Key (shift_id, order_number)=(…) already exists"). Both forms
  /// mean the same clash, and matching one of them only would make this
  /// depend on which layer happened to report it.
  private static isNumberClash(message: string): boolean {
    return (
      /orders_shift_order_number/.test(message) ||
      /\(shift_id,\s*order_number\)/.test(message)
    );
  }

  /// Two live bills that cannot both sit on one table.
  private static isTableClash(message: string): boolean {
    return /orders_one_active_per_table/.test(message) || /\(table_id\)=/.test(message);
  }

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
    if (!SyncEngineService.isNumberClash(message)) return false;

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
  private async nextOrderNumberForShift(
    shiftId: string,
    db: Tx | PrismaService = this.prisma,
  ): Promise<number> {
    const [row] = await db.$queryRawUnsafe<{ next: number }[]>(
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
   * Recover from an order arriving for a table that already has a live bill
   * on it (23505 on `orders_one_active_per_table`).
   *
   * The box allows one open order per table and the server does not, so the
   * server can send a second one at any time. There is no way to hold both
   * here — the index is what the till's whole floor model rests on — and
   * refusing the row loses somebody's bill. So the order lands without a
   * table: the money is right, the dishes are right, and a human can put it
   * back on a table once one of the two bills is closed.
   *
   * Deliberately not pushed back to the server. It is not wrong over there —
   * a server with no such rule can hold both — and sending `table_id = NULL`
   * would delete a fact the cafe's own admin shows. The two sides disagree
   * about this one column until staff close a bill, at which point the next
   * update of that order applies with its table and they agree again.
   */
  private async applyOrderWithoutTable(
    e: OutboxEntry,
    peerNode: string,
    err: any,
  ): Promise<boolean> {
    if (e.tableName !== 'orders' || e.op === 'DELETE' || !e.payload) return false;
    const message: string = err?.meta?.message ?? err?.message ?? '';
    if (!SyncEngineService.isTableClash(message)) return false;

    const payload = e.payload as Record<string, unknown>;
    const tableId = payload['table_id'];
    const orderId = payload['id'];
    if (typeof tableId !== 'string' || typeof orderId !== 'string') return false;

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
        `detached: table ${tableId} already has a live bill here, order applied without a table`,
      );
      await this.write(tx, { ...e, payload: { ...payload, table_id: null } }, peerNode);
    });

    this.log.warn(
      `apply: order ${orderId} arrived for table ${tableId}, which already has a live bill; applied without a table`,
    );
    return true;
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
        // Handlers are declared as returning void and are asynchronous in
        // practice — they fan out to websockets and read the order back. The
        // try/catch only ever covered a synchronous throw; the promise they
        // actually return was dropped, rejection and all, and an unhandled
        // rejection ends the process. A box that dies is the most complete way
        // for apply to stop, which is the one thing this must not do.
        const running = handler(landed) as unknown;
        if (
          typeof running === 'object' &&
          running !== null &&
          typeof (running as PromiseLike<unknown>).then === 'function'
        ) {
          (running as PromiseLike<unknown>).then(undefined, (err: any) => {
            this.log.warn(`applied handler failed: ${err?.message ?? err}`);
          });
        }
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
      // A recurring expense month generated on both sides (sync contract R11):
      // an untouched generated row never lands over an edit or a deletion of
      // ours; ours, untouched, takes the cloud's copy and gives way to any edit.
      const generated = await generatedMonth((sql, ...args) => tx.$queryRawUnsafe<any[]>(sql, ...args), e);
      if (generated === 'skip') return 'skipped';
      if (generated === 'apply') {
        await this.write(tx, e, peerNode);
        return 'applied';
      }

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
      let payload = e.payload ?? {};
      for (const guard of this.applyGuards.get(e.tableName) ?? []) {
        payload = await guard(tx, payload);
      }
      await tx.$executeRawUnsafe(
        `SELECT sync_apply_upsert($1, $2::jsonb)`,
        e.tableName,
        JSON.stringify(payload),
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
   *
   * Sessions go with it, and that is deliberate rather than incidental:
   * refresh_tokens is one of the tables swept below, so nobody can renew a
   * session into a cafe that is no longer here. The access tokens already
   * issued are handled by the binding id, which changes on every bind.
   */
  async resetForProvision(): Promise<void> {
    const rows = await this.prisma.$queryRawUnsafe<{ tablename: string }[]>(
      `SELECT tablename FROM pg_tables WHERE schemaname = 'public'
         AND tablename <> '_prisma_migrations'
         AND tablename NOT LIKE 'sync_%'`,
    );
    const tables = rows.map((r) => `"${r.tablename}"`).join(', ');
    if (tables) await this.prisma.$executeRawUnsafe(`TRUNCATE ${tables} RESTART IDENTITY CASCADE`);
    // sync_parked belongs here too: entries set aside for the branch that
    // just went are meaningless against the one arriving, and retrying them
    // would apply one cafe's rows to another. It is excluded from the sweep
    // above by the `sync_%` filter, so it has to be named.
    await this.prisma.$executeRawUnsafe(
      `TRUNCATE sync_outbox, sync_row_state, sync_conflicts, sync_parked RESTART IDENTITY`,
    );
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
    let salvaged = 0;
    await this.prisma.$transaction(
      async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL session_replication_role = replica`);
        for (const t of snap.tables) {
          if (!/^[a-z_]+$/.test(t.name)) continue; // only our own table names
          const rows = t.rows ?? [];
          if (rows.length === 0) continue;
          const json = JSON.stringify(rows);
          salvaged += await this.insertSnapshotRows(tx, t.name, rows);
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
        // A renumbered order can sit above its shift's counter, and then the
        // first order rung up after provisioning takes a number that is
        // already on a bill. Only when something was actually renumbered: the
        // clean path should not pay for the broken one.
        if (salvaged > 0) {
          await tx.$executeRawUnsafe(
            `UPDATE shifts s SET last_order_number = GREATEST(s.last_order_number, m.mx)
               FROM (SELECT shift_id, MAX(order_number) AS mx FROM orders GROUP BY shift_id) m
              WHERE m.shift_id = s.id`,
          );
        }
        await tx.$executeRawUnsafe(
          `UPDATE sync_state SET last_pulled_cursor = $1::bigint, last_pushed_id = 0,
                 last_error = NULL, updated_at = now() WHERE id = 'singleton'`,
          String(snap.cursor),
        );
      },
      { timeout: 180_000 },
    );
    this.log.warn(
      `sync: applied snapshot — ${total} rows across ${snap.tables.length} tables, cursor=${snap.cursor}` +
        (salvaged > 0 ? `, ${salvaged} order(s) salvaged (see sync_conflicts)` : ''),
    );
    return total;
  }

  /**
   * Load one table of a snapshot, surviving rows the box's own rules reject.
   *
   * `session_replication_role = replica` turns off foreign keys and the
   * capture trigger, but **not unique indexes** — those are enforced no matter
   * what the role says. The server has neither a per-shift order counter nor a
   * one-live-bill-per-table rule, so its own data can hold two orders this box
   * cannot both accept. One such pair used to take down the entire
   * provisioning transaction: the box could not be set up at all, which is
   * worse than the jam this started with.
   *
   * So the bulk insert is tried first and kept for the normal case — one
   * statement for the whole table, which is why provisioning is fast. If it
   * trips a unique index, the table is loaded row by row instead and each
   * clashing order is salvaged exactly as a live one would be: a taken number
   * becomes the next free one, a taken table becomes no table. Each salvage
   * leaves a `sync_conflicts` row.
   *
   * Nothing is pushed back. The whole snapshot path marks its rows as the
   * peer's and resets the push cursor; the server is not wrong over there, and
   * a box being provisioned has no business rewriting it. The conflict rows
   * are the record, and the next ordinary update of that order settles the two
   * sides.
   *
   * Returns how many rows had to be salvaged.
   */
  private async insertSnapshotRows(tx: Tx, name: string, rows: unknown[]): Promise<number> {
    const insert = `INSERT INTO "${name}" SELECT * FROM jsonb_populate_recordset(NULL::"${name}", $1::jsonb)`;

    // A statement that fails poisons the transaction, and this one is holding
    // the whole snapshot. The savepoint is what lets the batch carry on.
    await tx.$executeRawUnsafe(`SAVEPOINT snap_table`);
    try {
      await tx.$executeRawUnsafe(insert, JSON.stringify(rows));
      await tx.$executeRawUnsafe(`RELEASE SAVEPOINT snap_table`);
      return 0;
    } catch (err: any) {
      await tx.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT snap_table`);
      // Only orders have a salvage. A duplicate anywhere else is someone
      // else's bug and guessing at it would lose real rows quietly, so
      // provisioning stops and says which table it was.
      if (name !== 'orders') throw err;
      this.log.warn(
        `snapshot: ${name} would not load in one piece (${err?.message}); loading row by row`,
      );
    }

    let salvaged = 0;
    for (const row of rows as Record<string, unknown>[]) {
      let candidate = row;
      // Two tries is all it can need — a row has at most one taken number and
      // one taken table — and the third is there to fail loudly rather than
      // spin if that ever stops being true.
      for (let attempt = 0; attempt < 3; attempt++) {
        await tx.$executeRawUnsafe(`SAVEPOINT snap_row`);
        try {
          await tx.$executeRawUnsafe(insert, JSON.stringify([candidate]));
          await tx.$executeRawUnsafe(`RELEASE SAVEPOINT snap_row`);
          break;
        } catch (err: any) {
          await tx.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT snap_row`);
          const message: string = err?.meta?.message ?? err?.message ?? '';
          const shiftId = candidate['shift_id'];

          if (SyncEngineService.isNumberClash(message) && typeof shiftId === 'string') {
            const was = candidate['order_number'];
            const next = await this.nextOrderNumberForShift(shiftId, tx);
            await this.noteSnapshotConflict(
              tx,
              name,
              candidate,
              `renumbered: order_number ${String(was)} was taken in this shift, used ${next}`,
            );
            candidate = { ...candidate, order_number: next };
            salvaged++;
            continue;
          }

          if (SyncEngineService.isTableClash(message)) {
            const tableId = candidate['table_id'];
            await this.noteSnapshotConflict(
              tx,
              name,
              candidate,
              `detached: table ${String(tableId)} already has a live bill here, order applied without a table`,
            );
            candidate = { ...candidate, table_id: null };
            salvaged++;
            continue;
          }

          throw err;
        }
      }
    }
    return salvaged;
  }

  /// The conflict row for a salvaged snapshot order. The primary key is built
  /// by the same SQL that builds it for sync_row_state, so these row_pks match
  /// the ones the live path writes and can be joined against them.
  private async noteSnapshotConflict(
    tx: Tx,
    name: string,
    row: Record<string, unknown>,
    note: string,
  ): Promise<void> {
    await tx.$executeRawUnsafe(
      `INSERT INTO sync_conflicts
         (table_name, row_pk, losing_origin, losing_op, losing_payload, losing_updated_at, winning_updated_at, note)
       SELECT $1, sync_pick($2::jsonb, sync_pk_cols($1)), 'remote', 'INSERT', $2::jsonb, now(), now(), $3`,
      name,
      JSON.stringify(row),
      note,
    );
  }

  /**
   * Take on this box's own node name, in the database as well as in memory.
   *
   * The name is not a label the application keeps to itself: the capture
   * trigger reads `sync.node` out of the database to stamp every row this box
   * authors, and `ALTER DATABASE` is where that setting lives. A box that only
   * changed its mind in TypeScript would keep writing rows signed `local`.
   *
   * Every box used to be called `local`, which is why one Mado box never saw
   * the other's orders: the server serves rows by who wrote them, and two
   * boxes with one name are one box as far as it can tell.
   *
   * Rows already written under the old name are renamed too. They have to be:
   * `unsynced()` finds this box's queue by `origin = selfNode`, so leaving
   * them behind would hide everything the box has not yet pushed — on the box
   * this was written on, 260 rows the server has never seen.
   *
   * Idempotent, and cheap when there is nothing to do.
   */
  async adoptNodeIdentity(nodeId: string, previous = 'local'): Promise<void> {
    // Not parameterisable: both are identifiers/literals inside a DDL string.
    // nodeId is ours — generated here, never user input — but quote it anyway
    // rather than trusting that to stay true.
    await this.prisma.$executeRawUnsafe(
      `DO $do$ BEGIN
         EXECUTE format('ALTER DATABASE %I SET sync.node = %L', current_database(), ${this.quote(nodeId)});
       END $do$`,
    );
    // ALTER DATABASE only reaches sessions opened afterwards; this one is
    // already open and is about to write.
    await this.prisma.$executeRawUnsafe(`SELECT set_config('sync.node', $1, false)`, nodeId);

    if (previous === nodeId) return;
    const queued = await this.prisma.$executeRawUnsafe(
      `UPDATE sync_outbox SET origin = $1 WHERE origin = $2`,
      nodeId,
      previous,
    );
    const known = await this.prisma.$executeRawUnsafe(
      `UPDATE sync_row_state SET origin = $1 WHERE origin = $2`,
      nodeId,
      previous,
    );
    if (queued || known) {
      this.log.warn(
        `sync: this box is now ${nodeId} — renamed ${queued} queued and ${known} known rows from "${previous}"`,
      );
    }
  }

  /// A single-quoted SQL literal. Only for the DDL above, which cannot take a
  /// parameter.
  private quote(value: string): string {
    return `'${value.replace(/'/g, "''")}'`;
  }

  /**
   * What this box would tell the server about its own health.
   *
   * Every box that has been stuck so far was found by someone noticing in the
   * cafe — the server could not see a box's apply errors at all. These are the
   * figures it needs to tell a box that is quietly broken from one that is
   * merely switched off: how far it has read, how much it is holding, how much
   * it has had to set aside, what refused it last and when.
   *
   * Shape fixed by the other half of R7 (sync contract): every field optional,
   * send what there is.
   */
  async healthReport(): Promise<HealthReport> {
    const [state] = await this.prisma.$queryRawUnsafe<any[]>(
      `SELECT last_pulled_cursor, last_error, last_error_at FROM sync_state WHERE id = 'singleton'`,
    );
    const [oldest] = await this.prisma.$queryRawUnsafe<{ at: Date | null }[]>(
      // The age of the backlog, not its size: a box holding three rows for two
      // days is in worse trouble than one holding three hundred for a minute.
      `SELECT min(occurred_at) AS at FROM sync_outbox
        WHERE origin = ANY($1) AND synced_at IS NULL`,
      this.ourNames(),
    );
    return {
      node: this.cfg.selfNode,
      cursor: String(state?.last_pulled_cursor ?? 0),
      pendingOutbox: await this.pendingCount(),
      oldestPendingAt: oldest?.at ? new Date(oldest.at).toISOString() : null,
      parked: await this.parkedCount(),
      lastError: state?.last_error ?? null,
      lastErrorAt: state?.last_error_at ? new Date(state.last_error_at).toISOString() : null,
      schema: this.cfg.schema ?? null,
      appVersion: appVersion(),
    };
  }

  async getStatus(): Promise<SyncStatus> {
    const [state] = await this.prisma.$queryRawUnsafe<any[]>(`SELECT * FROM sync_state WHERE id = 'singleton'`);
    const pending = await this.pendingCount();
    const parked = await this.parkedCount();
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
      parked,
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
    // A reported error the server cannot date is one it has to treat as
    // either always current or never current, and it picks neither well. The
    // time rides along with the message rather than being a second thing
    // every caller must remember.
    if (patch['lastError'] !== undefined && patch['lastErrorAt'] === undefined) {
      patch = { ...patch, lastErrorAt: patch['lastError'] ? new Date() : null };
    }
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

/**
 * Sync contract R11, the box's half (the cloud's is `generatedMonth` in its
 * sync-engine.service.ts): a recurring expense's month has the same id on both
 * sides (accounting/recurring.ts), and a generated row nobody touched is a
 * default, not an edit.
 *  - Incoming untouched over a row we have: lands only when ours is untouched
 *    too (the cloud's copy wins a tie, so both sides end equal); over our
 *    edit or deletion it is skipped.
 *  - Incoming edit over our untouched month: lands, whatever the clocks say.
 * `null` — last-write-wins decides.
 */
export async function generatedMonth(
  q: (sql: string, ...args: unknown[]) => Promise<any[]>,
  e: OutboxEntry,
): Promise<'skip' | 'apply' | null> {
  if (e.tableName !== 'expenses' || e.op === 'DELETE' || !e.payload) return null;
  const incoming = e.payload as Record<string, unknown>;
  if (incoming.template_id == null) return null;
  let id: unknown;
  try {
    id = JSON.parse(e.rowPk)?.id;
  } catch {
    return null;
  }
  if (typeof id !== 'string') return null;
  const rows = await q(`SELECT to_jsonb(t) AS row FROM expenses t WHERE t.id::text = $1 LIMIT 1`, id);
  const mine = rows[0]?.row ?? null;
  if (!mine) return null;
  if (untouchedGenerated(incoming)) return untouchedGenerated(mine) ? 'apply' : 'skip';
  if (untouchedGenerated(mine)) return 'apply';
  return null;
}

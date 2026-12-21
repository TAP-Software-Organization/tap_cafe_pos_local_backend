import type { MachineReport } from './machine-report';
/** A single change captured in sync_outbox. `id`/`occurredAt` are the cursor
 *  and the last-write-wins clock respectively. */
export interface OutboxEntry {
  id: bigint;
  tableName: string;
  rowPk: string; // canonical jsonb text of the primary key
  op: 'INSERT' | 'UPDATE' | 'DELETE';
  payload: Record<string, unknown> | null;
  rowVersion: number;
  origin: string;
  occurredAt: Date;
}

/** Wire form of an OutboxEntry (BigInt/Date are not JSON-native). */
export interface WireEntry {
  id: string;
  tableName: string;
  rowPk: string;
  op: 'INSERT' | 'UPDATE' | 'DELETE';
  payload: Record<string, unknown> | null;
  rowVersion: number;
  origin: string;
  occurredAt: string; // ISO
}

export interface PushRequest {
  node: string;
  entries: WireEntry[];
}

export interface PushResponse {
  applied: number;
  conflicts: number;
  /** Highest entry id the server durably applied — the client marks up to here synced. */
  ackId: string;
}

export interface PullResponse {
  entries: WireEntry[];
  /** Cursor to pass as `since` on the next pull. */
  nextCursor: string;
  /** The remote pruned past our cursor: we can't catch up incrementally and
   *  must re-bootstrap from a snapshot (re-provision this box). */
  reset?: boolean;
}

export interface ApplyResult {
  applied: number;
  conflicts: number;
  /** Entries this box could not land and has set aside to try again. */
  parked: number;
  /** Highest entry id successfully processed (advance the cursor to here). */
  throughId: bigint;
  error?: string;
}

export interface SyncStatus {
  node: string;
  peer: string;
  role: string;
  enabled: boolean;
  online: boolean;
  pendingOutbox: number;
  /** Entries apply could not land and has set aside to retry. */
  parked: number;
  lastPulledCursor: string;
  lastPushedId: string;
  lastOnlineAt: Date | null;
  lastPushAt: Date | null;
  lastPullAt: Date | null;
  lastError: string | null;
  conflicts: number;
}

export function toWire(e: OutboxEntry): WireEntry {
  return {
    id: e.id.toString(),
    tableName: e.tableName,
    rowPk: e.rowPk,
    op: e.op,
    payload: e.payload,
    rowVersion: e.rowVersion,
    origin: e.origin,
    occurredAt: e.occurredAt.toISOString(),
  };
}

export function fromWire(w: WireEntry): OutboxEntry {
  return {
    id: BigInt(w.id),
    tableName: w.tableName,
    rowPk: w.rowPk,
    op: w.op,
    payload: w.payload,
    rowVersion: w.rowVersion,
    origin: w.origin,
    occurredAt: new Date(w.occurredAt),
  };
}

/// What a box tells the server about its own health (sync contract R7).
///
/// Every field is optional on the wire: a box sends what it has, and an older
/// box that sends nothing at all is itself a thing the server can see.
export interface HealthReport {
  node: string;
  cursor: string;
  pendingOutbox: number;
  /// When the oldest unpushed row was written — the age of the backlog.
  oldestPendingAt: string | null;
  parked: number;
  lastError: string | null;
  lastErrorAt: string | null;
  schema: string | null;
  appVersion: string | null;
  /// The computer under the box and how hard it is working. An older server ignores it.
  machine?: MachineReport;
}

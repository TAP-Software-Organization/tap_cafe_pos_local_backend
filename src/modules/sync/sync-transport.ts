import type { HealthReport, PullResponse, PushResponse, WireEntry } from './sync.types';

/**
 * How the client talks to its peer.
 *
 * The replication logic — capture, last-write-wins, conflict logging, echo
 * suppression — is transport-agnostic and lives in the engine. Only the wire
 * sits behind this interface, so HTTP and the socket are interchangeable and a
 * cafe on a network that mangles WebSockets can fall back without touching a
 * line of sync logic.
 */
export interface SyncTransport {
  readonly name: 'http' | 'socket';

  /** Open the connection. Resolves once usable, or throws if it cannot. */
  start(): Promise<void>;
  stop(): void;

  /** True when the peer is reachable right now. */
  connected(): boolean;

  /** Ship a batch upstream; resolves with what the peer durably applied. */
  push(node: string, entries: WireEntry[]): Promise<PushResponse>;

  /**
   * Ask for changes after `since`.
   *
   * HTTP holds the request open (long-poll). The socket returns immediately —
   * it does not need to wait, because the peer pushes new work through
   * {@link onChanges} the moment it exists.
   */
  pull(since: string, branchId?: string): Promise<PullResponse>;

  /**
   * Register a handler for changes the peer pushes unprompted.
   *
   * Only the socket transport ever calls it; HTTP leaves it unused, which is
   * what keeps the client loop identical across both.
   */
  onChanges(handler: (res: PullResponse) => void | Promise<void>): void;

  /** Fires when the link comes back, so the client can drain a backlog. */
  onReconnect(handler: () => void): void;

  /**
   * One row by primary key, for a child whose parent this box was never sent.
   *
   * Optional: a peer that does not serve it yet simply has none, and the child
   * parks instead — which is what happened before this existed.
   */
  fetchRow?(table: string, id: string, branchId?: string): Promise<WireEntry | null>;

  /**
   * Tell the peer how this box is doing (sync contract R7).
   *
   * Optional, like fetchRow: a peer that does not collect health yet simply
   * has nowhere to put it, and the box carries on. Nothing depends on the
   * answer — this is the box talking about itself, not asking for anything.
   */
  sendHealth?(report: HealthReport): Promise<void>;

  /**
   * The cloud says a command from the cabinet is waiting for this box
   * (docs/ONLINE-ORDER-COMMANDS.md in the cloud repo). Only a nudge: the box
   * fetches commands over HTTP. Optional — HTTP has no way to be told, and the
   * box polls instead.
   */
  onCommand?(handler: () => void): void;
}

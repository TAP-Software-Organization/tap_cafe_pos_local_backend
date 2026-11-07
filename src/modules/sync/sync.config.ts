/**
 * Runtime configuration for the sync engine. Built from env in the module, but
 * kept as a plain injectable value so tests can supply their own (e.g. to spin
 * up two engines pointing at two databases for a round-trip test).
 */
export interface SyncConfig {
  /** This node's own origin label. Local backend = 'local', remote = 'remote'. */
  selfNode: string;
  /// This box's latest applied migration, sent to the remote so it holds back
  /// columns this database doesn't have yet (remote box-schema.ts). Set at start.
  schema?: string | null;
  /** The peer's origin label — the value applied-writes are tagged with. */
  peerNode: string;
  /** 'client' dials out and runs the push/pull loops (local). 'server' only
   *  exposes the endpoints and applies what's pushed (remote). */
  role: 'client' | 'server';
  /** Whether the client loops run at all. */
  enabled: boolean;
  /** Base URL of the remote sync endpoints, e.g. https://api.example.com */
  remoteUrl?: string;
  /** Long-lived branch node credential presented on every sync request. */
  branchToken?: string;
  /** This node's branch id. When set, the client only pulls remote changes
   *  scoped to this branch (downstream isolation on a shared remote). */
  branchId?: string;
  /**
   * Base URL the remote serves image files from, e.g.
   * https://api.example.com/media. The `images` table rows sync like any other,
   * but the file bytes live on the remote's disk — the mirror downloads them
   * here so photos render on the cafe LAN with no internet. Defaults to the
   * remote origin + /media when only REMOTE_SYNC_URL is set.
   */
  remoteMediaUrl?: string;
  /** Max outbox rows shipped/applied per batch. */
  batchSize: number;
  /** Idle gap between upstream drains when the outbox is empty (ms). */
  pushIntervalMs: number;
  /** How long the downstream long-poll is held open server-side (seconds). */
  longPollSeconds: number;
  /** Backoff after a failed round-trip, before retrying (ms). */
  reconnectMs: number;
  /**
   * How the client reaches the peer. 'socket' is bidirectional and event
   * driven; 'http' is the long-poll fallback for networks that break WebSocket
   * upgrades. Socket.IO already negotiates its own fallback, so this is an
   * escape hatch rather than the first line of defence.
   */
  transport: 'socket' | 'http';
  /**
   * Safety catch-up interval on the socket transport (ms). The remote pushes
   * changes as they happen, so this only repairs a delivery missed across a
   * reconnect — it is not how changes normally arrive.
   */
  socketCatchUpMs: number;
  /**
   * Connection string the LISTEN session uses. Defaults to DATABASE_URL, but is
   * explicit because a process can host two engines pointing at two databases —
   * the round-trip tests do exactly that, and reading the env there would make
   * both listen to whichever one was set last.
   */
  databaseUrl?: string;
}

export const SYNC_CONFIG = 'SYNC_CONFIG';

/// Where the client hands a licence it fetched. A box registers one; the server
/// has no licence of its own and registers nothing.
export const LICENCE_INBOX = 'LICENCE_INBOX';
export interface LicenceInbox {
  readonly enabled: boolean;
  accept(signed: unknown, source: 'cloud'): unknown;
  standDown(): void;
  standBackUp(): void;
}

/** Build the sync config from environment variables (no ConfigModule needed,
 *  so the module drops cleanly into either backend). */
export function buildSyncConfig(env: NodeJS.ProcessEnv = process.env): SyncConfig {
  const role = (env.SYNC_ROLE ?? 'client') as 'client' | 'server';
  return {
    selfNode: env.SYNC_NODE ?? 'local',
    peerNode: env.SYNC_PEER ?? 'remote',
    role,
    enabled: (env.SYNC_ENABLED ?? 'true') !== 'false',
    remoteUrl: env.REMOTE_SYNC_URL?.replace(/\/+$/, ''),
    branchToken: env.BRANCH_SYNC_TOKEN,
    branchId: env.SYNC_BRANCH_ID,
    remoteMediaUrl: resolveMediaUrl(env.REMOTE_MEDIA_URL, env.REMOTE_SYNC_URL),
    batchSize: Number(env.SYNC_BATCH_SIZE ?? 200),
    pushIntervalMs: Number(env.SYNC_PUSH_INTERVAL_MS ?? 500),
    longPollSeconds: Number(env.SYNC_LONGPOLL_SECONDS ?? 25),
    reconnectMs: Number(env.SYNC_RECONNECT_MS ?? 3000),
    transport: (env.SYNC_TRANSPORT ?? 'socket') as 'socket' | 'http',
    socketCatchUpMs: Number(env.SYNC_SOCKET_CATCHUP_MS ?? 60000),
    databaseUrl: env.DATABASE_URL,
  };
}

/**
 * Where to download image files from. An explicit REMOTE_MEDIA_URL wins;
 * otherwise fall back to the sync remote's origin + /media, which is how the
 * remote serves its media tree. Returns undefined when neither is set (the
 * mirror then no-ops rather than guessing).
 */
function resolveMediaUrl(explicit?: string, remoteSyncUrl?: string): string | undefined {
  if (explicit) return explicit.replace(/\/+$/, '');
  if (!remoteSyncUrl) return undefined;
  try {
    return `${new URL(remoteSyncUrl).origin}/media`;
  } catch {
    return undefined;
  }
}

import { ConfigService } from '@nestjs/config';

/**
 * Runtime configuration for the sync engine. Built from env in the module, but
 * kept as a plain injectable value so tests can supply their own (e.g. to spin
 * up two engines pointing at two databases for a round-trip test).
 */
export interface SyncConfig {
  /** This node's own origin label. Local backend = 'local', remote = 'remote'. */
  selfNode: string;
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
  /** Max outbox rows shipped/applied per batch. */
  batchSize: number;
  /** Idle gap between upstream drains when the outbox is empty (ms). */
  pushIntervalMs: number;
  /** How long the downstream long-poll is held open server-side (seconds). */
  longPollSeconds: number;
  /** Backoff after a failed round-trip, before retrying (ms). */
  reconnectMs: number;
}

export const SYNC_CONFIG = 'SYNC_CONFIG';

export function buildSyncConfig(config: ConfigService): SyncConfig {
  const role = (config.get<string>('SYNC_ROLE') ?? 'client') as 'client' | 'server';
  return {
    selfNode: config.get<string>('SYNC_NODE') ?? 'local',
    peerNode: config.get<string>('SYNC_PEER') ?? 'remote',
    role,
    enabled: (config.get<string>('SYNC_ENABLED') ?? 'true') !== 'false',
    remoteUrl: config.get<string>('REMOTE_SYNC_URL')?.replace(/\/+$/, ''),
    branchToken: config.get<string>('BRANCH_SYNC_TOKEN'),
    branchId: config.get<string>('SYNC_BRANCH_ID'),
    batchSize: Number(config.get<string>('SYNC_BATCH_SIZE') ?? 200),
    pushIntervalMs: Number(config.get<string>('SYNC_PUSH_INTERVAL_MS') ?? 500),
    longPollSeconds: Number(config.get<string>('SYNC_LONGPOLL_SECONDS') ?? 25),
    reconnectMs: Number(config.get<string>('SYNC_RECONNECT_MS') ?? 3000),
  };
}

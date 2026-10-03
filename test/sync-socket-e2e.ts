/* eslint-disable no-console */
/**
 * Socket transport proof. Boots a real Nest app in the `server` role against a
 * remote database — gateway and all — and runs the real SyncClientService
 * against it over a real Socket.IO connection.
 *
 * What it is actually proving is that replication is *event driven*: a write on
 * either database reaches the other with no polling and no manual action, and
 * that an outage is survived rather than lost.
 *
 *   npx ts-node test/sync-socket-e2e.ts
 */
import { execSync } from 'child_process';
import { randomUUID } from 'crypto';
import { tmpdir } from 'os';
import { join } from 'path';
import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { PrismaClient } from '@prisma/client';
import { PrismaModule } from '../src/common/prisma/prisma.module';
import { SyncModule } from '../src/modules/sync/sync.module';
import { SyncEngineService } from '../src/modules/sync/sync-engine.service';
import { SyncNotifyService } from '../src/modules/sync/sync-notify.service';
import { ImageMirrorService } from '../src/modules/sync/image-mirror.service';
import { SyncClientService } from '../src/modules/sync/sync-client.service';
import type { SyncConfig } from '../src/modules/sync/sync.config';

// A provisioned box keeps its branch and token in `sync-config.json` at the
// repo root, and `loadPersistedConfig()` adopts that file over whatever env
// or literal config supplied — including the client built below. On a machine
// that has ever been provisioned, `cfg.branchId` silently becomes the real
// cafe's id, the client then asks for `/sync/pull?branch=<that id>`, and the
// server scopes the feed to it: outbox rows with no branch (tenants, branches)
// still arrive, while every row belonging to the branch this test created is
// filtered out. local -> remote passes, remote -> local never arrives, and it
// reads as broken replication rather than as a test reading a file it has no
// business reading. Pointing the lookup at a path that does not exist keeps
// this run dependent on this file alone.
process.env.SYNC_CONFIG_PATH = join(tmpdir(), 'sync-e2e-no-provisioned-box.json');

const BASE = process.env.DATABASE_URL || 'postgresql://rasuljumaniyazov@localhost:5432/pos_local_backend';
const withDb = (n: string) => {
  const u = new URL(BASE);
  u.pathname = '/' + n;
  return u.toString();
};
const ADMIN = withDb('postgres');
const LOCAL_URL = withDb('sync_ws_local');
const REMOTE_URL = withDb('sync_ws_remote');
const TOKEN = 'test-branch-token';
const SERVER_PORT = 3198;

const psql = (url: string, sql: string) =>
  execSync(`psql "${url}" -v ON_ERROR_STOP=1 -c "${sql.replace(/"/g, '\\"')}"`, { stdio: 'pipe' });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let failures = 0;
const check = (name: string, ok: boolean, d = '') => {
  console.log(`${ok ? '  ✓' : '  ✗ FAIL'} ${name}${!ok && d ? ' — ' + d : ''}`);
  if (!ok) failures++;
};
async function waitFor<T>(fn: () => Promise<T | null | undefined>, timeoutMs = 10000): Promise<T | null> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await sleep(150);
  }
  return null;
}

@Module({ imports: [ConfigModule.forRoot({ isGlobal: true }), PrismaModule, SyncModule] })
class SyncServerModule {}

async function bootServer() {
  process.env.DATABASE_URL = REMOTE_URL;
  process.env.SYNC_ROLE = 'server';
  process.env.SYNC_NODE = 'remote';
  process.env.SYNC_PEER = 'local';
  process.env.BRANCH_SYNC_TOKEN = TOKEN;
  const app = await NestFactory.create(SyncServerModule, { logger: false });
  await app.listen(SERVER_PORT);
  return app;
}

async function main() {
  console.log('=== setup: two DBs + migrate + node labels ===');
  for (const db of ['sync_ws_local', 'sync_ws_remote']) {
    psql(ADMIN, `DROP DATABASE IF EXISTS ${db}`);
    psql(ADMIN, `CREATE DATABASE ${db}`);
  }
  execSync('npx prisma migrate deploy', { env: { ...process.env, DATABASE_URL: LOCAL_URL }, stdio: 'pipe' });
  execSync('npx prisma migrate deploy', { env: { ...process.env, DATABASE_URL: REMOTE_URL }, stdio: 'pipe' });
  // Each database labels the writes it authors; this is what stops an applied
  // change from being shipped straight back.
  psql(ADMIN, `ALTER DATABASE sync_ws_local SET sync.node = 'local'`);
  psql(ADMIN, `ALTER DATABASE sync_ws_remote SET sync.node = 'remote'`);

  let server = await bootServer();
  console.log(`server (remote) listening on :${SERVER_PORT}`);

  const local = new PrismaClient({ datasources: { db: { url: LOCAL_URL } } });
  const remote = new PrismaClient({ datasources: { db: { url: REMOTE_URL } } });
  await local.$connect();
  await remote.$connect();

  // Both sides must already agree on tenant + branch; provisioning is not sync's job.
  const tenantId = randomUUID();
  const branchId = randomUUID();
  for (const db of [local, remote]) {
    await db.tenant.create({ data: { id: tenantId, name: 'T' } });
    await db.branch.create({ data: { id: branchId, tenantId, name: 'B' } });
  }

  const clientCfg: SyncConfig = {
    selfNode: 'local',
    peerNode: 'remote',
    role: 'client',
    enabled: true,
    remoteUrl: `http://localhost:${SERVER_PORT}`,
    branchToken: TOKEN,
    batchSize: 200,
    pushIntervalMs: 5000, // deliberately long: the notification must do the work
    longPollSeconds: 2,
    reconnectMs: 300,
    transport: 'socket',
    socketCatchUpMs: 30000, // deliberately long: the fan-out must do the work
    databaseUrl: LOCAL_URL,
  };
  const clientEngine = new SyncEngineService(local as any, clientCfg);
  const clientNotify = new SyncNotifyService();
  const clientImages = new ImageMirrorService(local as any, clientCfg);
  const client = new SyncClientService(
    clientEngine,
    clientNotify,
    clientImages,
    clientCfg,
  );
  await client.onModuleInit();
  await sleep(800); // let the socket connect and the first catch-up land

  console.log('\n=== A. local write reaches remote over the socket ===');
  const catId = randomUUID();
  const tA = Date.now();
  await local.category.create({ data: { id: catId, branchId, nameEn: 'WS-Salads' } });
  const onRemote = await waitFor(async () => {
    const r = await remote.category.findUnique({ where: { id: catId } });
    return r?.nameEn === 'WS-Salads' ? r : null;
  });
  check('local write auto-pushed to remote', !!onRemote, 'never arrived');
  // The push interval is 5s; anything faster proves the notification woke it.
  check(
    `push was notification-driven, not timer-driven (${Date.now() - tA}ms < 5000ms interval)`,
    !!onRemote && Date.now() - tA < 5000,
  );

  console.log('\n=== B. remote write is pushed down to local ===');
  const tB = Date.now();
  await remote.category.update({ where: { id: catId }, data: { nameEn: 'WS-Cold-Salads' } });
  const onLocal = await waitFor(async () => {
    const r = await local.category.findUnique({ where: { id: catId } });
    return r?.nameEn === 'WS-Cold-Salads' ? r : null;
  });
  check('remote write auto-delivered to local', !!onLocal, 'never arrived');
  // Catch-up is 30s away; arriving sooner proves the server fanned it out.
  check(
    `delivery was fan-out, not catch-up polling (${Date.now() - tB}ms < 30000ms)`,
    !!onLocal && Date.now() - tB < 30000,
  );

  console.log('\n=== C. an outage is survived, not lost ===');
  await server.close();
  await sleep(400);
  const offlineId = randomUUID();
  await local.category.create({ data: { id: offlineId, branchId, nameEn: 'WS-Offline' } });
  await sleep(600);
  const stillMissing = await remote.category.findUnique({ where: { id: offlineId } });
  check('write made while offline has not reached remote yet', !stillMissing);

  // A change authored on the far side during the same outage must also survive.
  const remoteOnlyId = randomUUID();
  await remote.category.create({ data: { id: remoteOnlyId, branchId, nameEn: 'WS-RemoteOffline' } });

  server = await bootServer();
  const backUp = await waitFor(async () => {
    const r = await remote.category.findUnique({ where: { id: offlineId } });
    return r?.nameEn === 'WS-Offline' ? r : null;
  }, 20000);
  check('queued local write drains after reconnect', !!backUp, 'outbox never drained');

  const pulledAfter = await waitFor(async () => {
    const r = await local.category.findUnique({ where: { id: remoteOnlyId } });
    return r?.nameEn === 'WS-RemoteOffline' ? r : null;
  }, 20000);
  check('remote write made during the outage arrives after reconnect', !!pulledAfter);

  console.log('\n=== D. echo suppression: nothing bounces back ===');
  // Every row applied from the peer is tagged with the peer's origin, so it must
  // never re-enter this node's own outbox. A loop here would be unbounded.
  const echoed = await local.$queryRawUnsafe<any[]>(
    `SELECT count(*)::int AS n FROM sync_outbox WHERE origin <> 'local'`,
  );
  check('local outbox holds only locally-authored rows', echoed[0]?.n === 0, `found ${echoed[0]?.n}`);

  console.log('\n=== E. status reports the socket transport online ===');
  const status = await clientEngine.getStatus();
  check('client reports online', status.online === true, JSON.stringify({ online: status.online, err: status.lastError }));

  // teardown
  await client.onModuleDestroy();
  await clientNotify.onModuleDestroy();
  await sleep(400);
  await local.$disconnect();
  await remote.$disconnect();
  await server.close();
  const dropDb = (name: string) => {
    try {
      psql(ADMIN, `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='${name}' AND pid<>pg_backend_pid()`);
      psql(ADMIN, `DROP DATABASE IF EXISTS ${name}`);
    } catch {
      console.warn(`  (teardown: could not drop ${name}, ignoring)`);
    }
  };
  dropDb('sync_ws_local');
  dropDb('sync_ws_remote');

  console.log(`\n${failures === 0 ? '✅ SOCKET E2E PASSED' : `❌ ${failures} CHECK(S) FAILED`}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

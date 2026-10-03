/* eslint-disable no-console */
/**
 * HTTP transport proof. Boots a real Nest app in the `server` role (remote DB)
 * and runs the real SyncClientService against it over HTTP — exercising the
 * token-guarded /sync/push, the long-poll /sync/pull, and the automatic push +
 * pull loops. A write on one DB must land on the other with NO manual action.
 *
 *   npx ts-node test/sync-http-e2e.ts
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
const LOCAL_URL = withDb('sync_http_local');
const REMOTE_URL = withDb('sync_http_remote');
const TOKEN = 'test-branch-token';
const SERVER_PORT = 3199;

const psql = (url: string, sql: string) =>
  execSync(`psql "${url}" -v ON_ERROR_STOP=1 -c "${sql.replace(/"/g, '\\"')}"`, { stdio: 'pipe' });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let failures = 0;
const check = (name: string, ok: boolean, d = '') => {
  console.log(`${ok ? '  ✓' : '  ✗ FAIL'} ${name}${!ok && d ? ' — ' + d : ''}`);
  if (!ok) failures++;
};
async function waitFor<T>(desc: string, fn: () => Promise<T | null | undefined>, timeoutMs = 8000): Promise<T | null> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await sleep(200);
  }
  return null;
}

// Minimal server app: just Config + Prisma + Sync, in the `server` role.
@Module({ imports: [ConfigModule.forRoot({ isGlobal: true }), PrismaModule, SyncModule] })
class SyncServerModule {}

async function main() {
  console.log('=== setup: two DBs + migrate + node labels ===');
  for (const db of ['sync_http_local', 'sync_http_remote']) {
    psql(ADMIN, `DROP DATABASE IF EXISTS ${db}`);
    psql(ADMIN, `CREATE DATABASE ${db}`);
  }
  execSync(`npx prisma migrate deploy`, { env: { ...process.env, DATABASE_URL: LOCAL_URL }, stdio: 'pipe' });
  execSync(`npx prisma migrate deploy`, { env: { ...process.env, DATABASE_URL: REMOTE_URL }, stdio: 'pipe' });
  psql(ADMIN, `ALTER DATABASE sync_http_local SET sync.node = 'local'`);
  psql(ADMIN, `ALTER DATABASE sync_http_remote SET sync.node = 'remote'`);

  // Boot the server (remote) over HTTP.
  process.env.DATABASE_URL = REMOTE_URL;
  process.env.SYNC_ROLE = 'server';
  process.env.SYNC_NODE = 'remote';
  process.env.SYNC_PEER = 'local';
  process.env.BRANCH_SYNC_TOKEN = TOKEN;
  const server = await NestFactory.create(SyncServerModule, { logger: false });
  await server.listen(SERVER_PORT);
  console.log(`server (remote) listening on :${SERVER_PORT}`);

  // Seed identical tenant+branch on both sides (provisioning precondition).
  const local = new PrismaClient({ datasources: { db: { url: LOCAL_URL } } });
  const remote = new PrismaClient({ datasources: { db: { url: REMOTE_URL } } });
  await local.$connect();
  await remote.$connect();
  const tenantId = randomUUID();
  const branchId = randomUUID();
  for (const db of [local, remote]) {
    await db.tenant.create({ data: { id: tenantId, name: 'T' } });
    await db.branch.create({ data: { id: branchId, tenantId, name: 'B' } });
  }

  // Real sync client (local) pointed at the server over HTTP.
  const clientCfg: SyncConfig = {
    selfNode: 'local',
    peerNode: 'remote',
    role: 'client',
    enabled: true,
    remoteUrl: `http://localhost:${SERVER_PORT}`,
    branchToken: TOKEN,
    batchSize: 200,
    pushIntervalMs: 250,
    longPollSeconds: 2,
    reconnectMs: 500,
    transport: 'http',
    socketCatchUpMs: 60000,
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
  await client.onModuleInit(); // starts push + pull loops

  console.log('\n=== A. write on LOCAL auto-pushes to REMOTE over HTTP ===');
  const catId = randomUUID();
  await local.category.create({ data: { id: catId, branchId, nameEn: 'HTTP-Salads' } });
  const onRemote = await waitFor('category reached remote', async () => {
    const r = await remote.category.findUnique({ where: { id: catId } });
    return r?.nameEn === 'HTTP-Salads' ? r : null;
  });
  check('local write auto-pushed to remote (no manual action)', !!onRemote);

  console.log('\n=== B. write on REMOTE auto-delivers to LOCAL via long-poll ===');
  await remote.category.update({ where: { id: catId }, data: { nameEn: 'HTTP-Cold-Salads' } });
  const onLocal = await waitFor('remote edit reached local', async () => {
    const r = await local.category.findUnique({ where: { id: catId } });
    return r?.nameEn === 'HTTP-Cold-Salads' ? r : null;
  });
  check('remote write auto-delivered to local (long-poll)', !!onLocal);

  console.log('\n=== C. online status is reported ===');
  const status = await clientEngine.getStatus();
  check('client reports online', status.online === true, JSON.stringify({ online: status.online, err: status.lastError }));

  // teardown
  await client.onModuleDestroy();
  await clientNotify.onModuleDestroy();
  await sleep(500);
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
  dropDb('sync_http_local');
  dropDb('sync_http_remote');

  console.log(`\n${failures === 0 ? '✅ HTTP E2E PASSED' : `❌ ${failures} CHECK(S) FAILED`}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

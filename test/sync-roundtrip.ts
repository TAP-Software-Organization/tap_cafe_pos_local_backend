/* eslint-disable no-console */
/**
 * End-to-end proof of the bidirectional sync engine across TWO real Postgres
 * databases (a stand-in "local" and "remote"). Simulates the exact transport
 * the HTTP layer uses: push = remote.apply(local.pendingBatch); pull =
 * local.apply(remote.serve(cursor)). Run:  npx ts-node test/sync-roundtrip.ts
 */
import { execSync } from 'child_process';
import { randomUUID } from 'crypto';
import { PrismaClient } from '@prisma/client';
import { SyncEngineService } from '../src/modules/sync/sync-engine.service';
import type { SyncConfig } from '../src/modules/sync/sync.config';

const BASE = process.env.DATABASE_URL || 'postgresql://rasuljumaniyazov@localhost:5432/pos_local_backend';
function withDb(name: string) {
  const u = new URL(BASE);
  u.pathname = '/' + name;
  return u.toString();
}
const ADMIN = withDb('postgres');
const LOCAL_DB = 'sync_test_local';
const REMOTE_DB = 'sync_test_remote';
const LOCAL_URL = withDb(LOCAL_DB);
const REMOTE_URL = withDb(REMOTE_DB);

function psql(url: string, sql: string) {
  execSync(`psql "${url}" -v ON_ERROR_STOP=1 -c "${sql.replace(/"/g, '\\"')}"`, { stdio: 'pipe' });
}

let failures = 0;
function check(name: string, cond: boolean, detail = '') {
  console.log(`${cond ? '  ✓' : '  ✗ FAIL'} ${name}${detail && !cond ? ' — ' + detail : ''}`);
  if (!cond) failures++;
}

const cfg = (selfNode: string, peerNode: string): SyncConfig => ({
  selfNode,
  peerNode,
  role: 'server',
  enabled: false,
  batchSize: 500,
  pushIntervalMs: 500,
  longPollSeconds: 1,
  reconnectMs: 1000,
  // This test drives the engine directly, with no transport and no loops
  // running, so these only need to satisfy the type.
  transport: 'socket',
  socketCatchUpMs: 60000,
});

async function main() {
  console.log('=== setup: create two test databases + migrate ===');
  psql(ADMIN, `DROP DATABASE IF EXISTS ${LOCAL_DB}`);
  psql(ADMIN, `DROP DATABASE IF EXISTS ${REMOTE_DB}`);
  psql(ADMIN, `CREATE DATABASE ${LOCAL_DB}`);
  psql(ADMIN, `CREATE DATABASE ${REMOTE_DB}`);
  execSync(`npx prisma migrate deploy`, { env: { ...process.env, DATABASE_URL: LOCAL_URL }, stdio: 'pipe' });
  execSync(`npx prisma migrate deploy`, { env: { ...process.env, DATABASE_URL: REMOTE_URL }, stdio: 'pipe' });
  // node identity per DB (the trigger tags authored writes with this)
  psql(ADMIN, `ALTER DATABASE ${LOCAL_DB} SET sync.node = 'local'`);
  psql(ADMIN, `ALTER DATABASE ${REMOTE_DB} SET sync.node = 'remote'`);

  const local = new PrismaClient({ datasources: { db: { url: LOCAL_URL } } });
  const remote = new PrismaClient({ datasources: { db: { url: REMOTE_URL } } });
  await local.$connect();
  await remote.$connect();
  const eLocal = new SyncEngineService(local as any, cfg('local', 'remote'));
  const eRemote = new SyncEngineService(remote as any, cfg('remote', 'local'));

  // sanity: node identity really took effect
  const ln = await local.$queryRawUnsafe<any[]>(`SELECT current_setting('sync.node', true) AS n`);
  const rn = await remote.$queryRawUnsafe<any[]>(`SELECT current_setting('sync.node', true) AS n`);
  check('local db node = local', ln[0].n === 'local', `got ${ln[0].n}`);
  check('remote db node = remote', rn[0].n === 'remote', `got ${rn[0].n}`);

  // provisioning precondition: identical tenant + branch on both sides
  const tenantId = randomUUID();
  const branchId = randomUUID();
  for (const db of [local, remote]) {
    await db.tenant.create({ data: { id: tenantId, name: 'T' } });
    await db.branch.create({ data: { id: branchId, tenantId, name: 'B' } });
  }

  // transport simulation ------------------------------------------------
  const pushLocalToRemote = async () => {
    const batch = await eLocal.pendingBatch();
    if (!batch.length) return;
    const res = await eRemote.apply(batch, 'local');
    await eLocal.markSynced(batch.filter((e) => e.id <= res.throughId).map((e) => e.id));
  };
  const pullRemoteToLocal = async () => {
    const cursor = await eLocal.getCursor();
    const entries = await eRemote.serve(cursor);
    if (!entries.length) return;
    const res = await eLocal.apply(entries, 'remote');
    const next = res.error ? res.throughId : entries[entries.length - 1].id;
    await eLocal.patchState({ lastPulledCursor: next });
  };

  // 1) INSERT local → remote -------------------------------------------
  console.log('\n=== 1. create category on LOCAL, push to REMOTE ===');
  const catId = randomUUID();
  await local.category.create({ data: { id: catId, branchId, nameEn: 'Salads' } });
  await pushLocalToRemote();
  const rCat = await remote.category.findUnique({ where: { id: catId } });
  check('category present on remote', rCat?.nameEn === 'Salads');
  const rOutboxEcho = await remote.$queryRawUnsafe<any[]>(
    `SELECT count(*)::int AS n FROM sync_outbox WHERE origin='remote' AND table_name='categories' AND row_pk=$1`,
    `{"id": "${catId}"}`,
  );
  check('no echo entry authored on remote', rOutboxEcho[0].n === 0);

  // 2) UPDATE remote → local (downstream, no echo) ----------------------
  console.log('\n=== 2. edit category on REMOTE, pull to LOCAL ===');
  await remote.category.update({ where: { id: catId }, data: { nameEn: 'Cold Salads' } });
  await pullRemoteToLocal();
  const lCat = await local.category.findUnique({ where: { id: catId } });
  check('local reflects remote edit', lCat?.nameEn === 'Cold Salads');
  const lPendingAfterPull = await eLocal.pendingCount();
  // the applied remote edit must NOT become a local outbox entry (no echo loop)
  await pushLocalToRemote();
  const rCat2 = await remote.category.findUnique({ where: { id: catId } });
  check('no echo loop (remote value stable after local push)', rCat2?.nameEn === 'Cold Salads',
    `pending=${lPendingAfterPull}`);

  // 3) composite-PK join table (combo_categories) ----------------------
  console.log('\n=== 3. combo + combo_categories (composite PK) local → remote ===');
  const comboId = randomUUID();
  await local.combo.create({ data: { id: comboId, branchId, nameEn: 'Lunch Combo', basePrice: '25.00' } });
  await local.comboCategory.create({ data: { comboId, categoryId: catId } });
  await pushLocalToRemote();
  const rJoin = await remote.comboCategory.count({ where: { comboId, categoryId: catId } });
  check('composite-PK join row synced to remote', rJoin === 1);

  // 4) DELETE local → remote -------------------------------------------
  console.log('\n=== 4. delete combo_categories row local → remote ===');
  await local.comboCategory.delete({ where: { comboId_categoryId: { comboId, categoryId: catId } } });
  await pushLocalToRemote();
  const rJoin2 = await remote.comboCategory.count({ where: { comboId, categoryId: catId } });
  check('delete propagated to remote', rJoin2 === 0);

  // 5) offline conflict: both edit same row, local newer ---------------
  console.log('\n=== 5. offline conflict (both edit category; local newer wins, loser logged) ===');
  await remote.category.update({ where: { id: catId }, data: { nameEn: 'REMOTE-EDIT' } });
  await new Promise((r) => setTimeout(r, 15));
  await local.category.update({ where: { id: catId }, data: { nameEn: 'LOCAL-EDIT' } });
  // exchange both ways
  await pushLocalToRemote();
  await pullRemoteToLocal();
  const lFinal = await local.category.findUnique({ where: { id: catId } });
  const rFinal = await remote.category.findUnique({ where: { id: catId } });
  check('local kept LOCAL-EDIT', lFinal?.nameEn === 'LOCAL-EDIT', `got ${lFinal?.nameEn}`);
  check('remote converged to LOCAL-EDIT', rFinal?.nameEn === 'LOCAL-EDIT', `got ${rFinal?.nameEn}`);
  const conflicts = await local.$queryRawUnsafe<any[]>(`SELECT count(*)::int AS n FROM sync_conflicts`);
  check('losing remote edit logged as conflict on local', conflicts[0].n >= 1, `count=${conflicts[0].n}`);

  await local.$disconnect();
  await remote.$disconnect();

  console.log('\n=== teardown ===');
  psql(ADMIN, `DROP DATABASE IF EXISTS ${LOCAL_DB}`);
  psql(ADMIN, `DROP DATABASE IF EXISTS ${REMOTE_DB}`);

  console.log(`\n${failures === 0 ? '✅ ALL CHECKS PASSED' : `❌ ${failures} CHECK(S) FAILED`}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

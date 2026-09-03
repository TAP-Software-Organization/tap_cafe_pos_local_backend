/* eslint-disable no-console */
/**
 * Issues, lists and revokes the per-branch sync credentials.
 *
 * Run this on whichever node accepts sockets (the remote), because that is the
 * database the token is checked against. The plaintext is printed once and then
 * only its hash is kept — if it is lost, issue another and revoke the old one.
 *
 *   npx ts-node -r tsconfig-paths/register scripts/sync-token.ts issue <branchId> ["till 1"]
 *   npx ts-node -r tsconfig-paths/register scripts/sync-token.ts list [branchId]
 *   npx ts-node -r tsconfig-paths/register scripts/sync-token.ts revoke <tokenId>
 */
import { PrismaClient } from '@prisma/client';
import { createHash, randomBytes } from 'crypto';

const prisma = new PrismaClient();
const hash = (t: string) => createHash('sha256').update(t, 'utf8').digest('hex');

async function issue(branchId: string, label?: string) {
  const branch = await prisma.$queryRawUnsafe<{ id: string; name: string }[]>(
    `SELECT id::text, name FROM branches WHERE id = $1::uuid`,
    branchId,
  );
  if (!branch.length) throw new Error(`no branch ${branchId}`);

  const token = randomBytes(32).toString('base64url');
  await prisma.$executeRawUnsafe(
    `INSERT INTO sync_branch_tokens (branch_id, token_hash, label) VALUES ($1::uuid, $2, $3)`,
    branchId,
    hash(token),
    label ?? null,
  );

  console.log(`\n  branch : ${branch[0].name} (${branchId})`);
  if (label) console.log(`  label  : ${label}`);
  console.log(`\n  BRANCH_SYNC_TOKEN=${token}\n`);
  console.log('  Put that in the cafe box\'s .env. It is not stored anywhere in');
  console.log('  readable form and cannot be shown again.\n');
}

async function list(branchId?: string) {
  const rows = await prisma.$queryRawUnsafe<any[]>(
    `SELECT t.id::text, t.branch_id::text, b.name, t.label,
            t.created_at, t.last_seen_at, t.revoked_at
       FROM sync_branch_tokens t
       LEFT JOIN branches b ON b.id = t.branch_id
      ${branchId ? 'WHERE t.branch_id = $1::uuid' : ''}
      ORDER BY t.created_at DESC`,
    ...(branchId ? [branchId] : []),
  );
  if (!rows.length) return console.log('  no tokens issued — the shared secret is still accepted');
  for (const r of rows) {
    const state = r.revoked_at ? 'REVOKED' : 'active';
    const seen = r.last_seen_at ? new Date(r.last_seen_at).toISOString().slice(0, 16) : 'never used';
    console.log(`  ${r.id}  ${String(r.name ?? r.branch_id).padEnd(18)} ${state.padEnd(8)} seen ${seen}  ${r.label ?? ''}`);
  }
}

async function revoke(id: string) {
  const n = await prisma.$executeRawUnsafe(
    `UPDATE sync_branch_tokens SET revoked_at = now() WHERE id = $1::uuid AND revoked_at IS NULL`,
    id,
  );
  console.log(n ? `  revoked ${id}` : `  ${id} not found, or already revoked`);
}

async function main() {
  const [cmd, a, b] = process.argv.slice(2);
  if (cmd === 'issue' && a) await issue(a, b);
  else if (cmd === 'list') await list(a);
  else if (cmd === 'revoke' && a) await revoke(a);
  else {
    console.error('usage: sync-token.ts issue <branchId> [label] | list [branchId] | revoke <tokenId>');
    process.exitCode = 1;
  }
  await prisma.$disconnect();
}

main().catch(async (e) => {
  console.error(e.message);
  await prisma.$disconnect();
  process.exit(1);
});

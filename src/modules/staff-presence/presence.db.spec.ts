import { PrismaClient } from '@prisma/client';
import { PresenceTracker } from './presence-tracker.service';
import { StaffPresenceService } from './staff-presence.service';
import { MANUAL_MAX_MS } from './presence-rules';

/**
 * The tracker against a real database (card #171): its raw SQL, the capture
 * trigger, and «кто сейчас на смене».
 *
 *   PRESENCE_TEST_DATABASE_URL=postgresql://…/scratch npx jest presence.db
 */
const url = process.env.PRESENCE_TEST_DATABASE_URL;
const withDb = url ? describe : describe.skip;

withDb('staff presence on Postgres', () => {
  let prisma: PrismaClient;
  let branchId = '';
  let a = '';
  let b = '';
  const T0 = new Date(Date.now() - 20 * 60 * 60_000);
  const at = (min: number) => new Date(T0.getTime() + min * 60_000);

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url } } });
    const tag = Date.now().toString().slice(-7);
    const tenant = await prisma.tenant.create({ data: { name: `Presence ${tag}` } });
    branchId = (await prisma.branch.create({ data: { tenantId: tenant.id, name: 'Bayhan' } })).id;
    a = (await prisma.user.create({ data: { tenantId: tenant.id, phone: `+9936${tag}3`, username: 'Aýna' } })).id;
    b = (await prisma.user.create({ data: { tenantId: tenant.id, phone: `+9936${tag}4`, username: 'Batyr' } })).id;
  }, 30_000);

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  it('opens, extends, closes at the last sign of life, and every write is captured', async () => {
    const t = new PresenceTracker(prisma as never);
    await t.seen(a, branchId, at(0));
    await t.seen(a, branchId, at(10));
    await t.sweep(at(11));
    await t.sweep(at(10 + 16));
    const rows = await prisma.staffPresence.findMany({ where: { userId: a } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ source: 'auto', startedAt: at(0), endedAt: at(10) });
    const [{ n }] = await prisma.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM sync_outbox WHERE table_name = 'staff_presence' AND payload->>'user_id' = ${a}`;
    expect(Number(n)).toBeGreaterThanOrEqual(3);
  });

  it('a restarted box closes what nobody tracks, and caps a forgotten «Пришёл»', async () => {
    await prisma.staffPresence.create({ data: { branchId, userId: b, startedAt: at(0), lastSeenAt: at(30), source: 'auto' } });
    const t = new PresenceTracker(prisma as never);
    await t.checkIn(b, branchId, at(0));
    await t.sweep(new Date(at(0).getTime() + MANUAL_MAX_MS + 60_000));
    const rows = await prisma.staffPresence.findMany({ where: { userId: b }, orderBy: { source: 'asc' } });
    expect(rows.find((r) => r.source === 'auto')!.endedAt).toEqual(at(30));
    expect(rows.find((r) => r.source === 'manual')!.endedAt).toEqual(new Date(at(0).getTime() + MANUAL_MAX_MS));
  });

  it('«кто сейчас на смене» and «мои минуты»', async () => {
    const t = new PresenceTracker(prisma as never);
    const svc = new StaffPresenceService(prisma as never, t);
    const now = new Date();
    await t.seen(a, branchId, new Date(now.getTime() - 30 * 60_000));
    await t.seen(a, branchId, now);
    await t.sweep(now);
    const on = await svc.onShift(branchId, now);
    expect(on.map((p) => p.name)).toContain('Aýna');
    expect(on.map((p) => p.name)).not.toContain('Batyr');
    const me = await svc.me(a, now);
    expect(me.onShift).toBe(true);
  });
});

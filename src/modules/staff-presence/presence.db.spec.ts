import { PrismaClient } from '@prisma/client';
import { PresenceTracker } from './presence-tracker.service';
import { StaffPresenceService } from './staff-presence.service';
import { AUTO_MAX_MS, MANUAL_MAX_MS } from './presence-rules';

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

  // Review 30 Nov 2026.
  it('a stretch nobody tracks ends 16 hours after it started, whatever its last sign of life', async () => {
    const now = new Date();
    const start = new Date(now.getTime() - 40 * 3_600_000);
    const row = await prisma.staffPresence.create({
      data: { branchId, userId: b, startedAt: start, lastSeenAt: new Date(now.getTime() - 60_000), source: 'auto' },
    });
    await new PresenceTracker(prisma as never).sweep(now);
    const after = await prisma.staffPresence.findUniqueOrThrow({ where: { id: row.id } });
    expect(after.endedAt).toEqual(new Date(start.getTime() + AUTO_MAX_MS));
    expect(after.lastSeenAt).toEqual(after.endedAt);
  });

  it('«мои минуты» are what the admin’s table shows: corrections and additions count', async () => {
    const tz = 'Asia/Ashgabat';
    const user = (await prisma.user.create({ data: { tenantId: (await prisma.branch.findUniqueOrThrow({ where: { id: branchId } })).tenantId, phone: `+9936${Date.now().toString().slice(-7)}5`, username: 'Merdan' } })).id;
    const svc = new StaffPresenceService(prisma as never, new PresenceTracker(prisma as never));
    // A moment late enough in the cafe's day that the rows below are all today.
    const ymd = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    const local = (hm: string) => new Date(`${ymd}T${hm}:00+05:00`);
    const now = local('23:00');
    const box = await prisma.staffPresence.create({ data: { branchId, userId: user, startedAt: local('09:00'), lastSeenAt: local('18:00'), endedAt: local('18:00'), source: 'auto' } });
    // The admin says it was 10:00–18:00, and adds 19:00–20:00 the box never saw.
    await prisma.staffPresence.create({ data: { branchId, userId: user, startedAt: local('10:00'), lastSeenAt: local('18:00'), endedAt: local('18:00'), source: 'edited', replacesId: box.id, note: 'опоздал' } });
    await prisma.staffPresence.create({ data: { branchId, userId: user, startedAt: local('19:00'), lastSeenAt: local('20:00'), endedAt: local('20:00'), source: 'edited', note: 'забыл телефон' } });
    // A box row the admin deleted counts for nothing.
    const gone = await prisma.staffPresence.create({ data: { branchId, userId: user, startedAt: local('21:00'), lastSeenAt: local('22:00'), endedAt: local('22:00'), source: 'auto' } });
    await prisma.staffPresence.create({ data: { branchId, userId: user, startedAt: gone.startedAt, lastSeenAt: gone.lastSeenAt, endedAt: gone.endedAt, source: 'edited', replacesId: gone.id, deletedAt: now, note: 'не работал' } });
    expect((await svc.me(user, now)).todayMinutes).toBe(8 * 60 + 60);
    // A shift begun yesterday at 23:50 with a «Пришёл» at 00:05 today is yesterday's, as in the cloud.
    const prev = new Date(local('12:00').getTime() - 24 * 3_600_000);
    const yday = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(prev);
    const night = await prisma.user.create({ data: { tenantId: (await prisma.branch.findUniqueOrThrow({ where: { id: branchId } })).tenantId, phone: `+9936${Date.now().toString().slice(-7)}6`, username: 'Gülnar' } });
    await prisma.staffPresence.create({ data: { branchId, userId: night.id, startedAt: new Date(`${yday}T23:50:00+05:00`), lastSeenAt: local('08:00'), endedAt: local('08:00'), source: 'auto' } });
    await prisma.staffPresence.create({ data: { branchId, userId: night.id, startedAt: local('00:05'), lastSeenAt: local('08:00'), endedAt: local('08:00'), source: 'manual' } });
    await prisma.staffPresence.create({ data: { branchId, userId: night.id, startedAt: local('10:00'), lastSeenAt: local('11:00'), endedAt: local('11:00'), source: 'auto' } });
    expect((await svc.me(night.id, now)).todayMinutes).toBe(60);
    // One correction per box row.
    await expect(
      prisma.staffPresence.create({ data: { branchId, userId: user, startedAt: local('09:00'), lastSeenAt: local('09:00'), source: 'edited', replacesId: box.id } }),
    ).rejects.toMatchObject({ code: 'P2002' });
  });
});

import { randomUUID } from 'crypto';
import { AUTO_MAX_MS, MANUAL_MAX_MS, PRESENCE_GAP_MS, stepFor, stretchesOf, unionMinutes } from './presence-rules';
import { PresenceTracker } from './presence-tracker.service';

const T0 = new Date('2026-11-29T09:00:00Z');
const at = (min: number) => new Date(T0.getTime() + min * 60_000);
const B = '00000000-0000-0000-0000-00000000000b';
const U = '00000000-0000-0000-0000-0000000000a1';

describe('presence rules (card #171)', () => {
  it('opens on the first sign of life and extends within the gap', () => {
    expect(stepFor(null, at(0)).kind).toBe('open');
    expect(stepFor({ startedAt: at(0), lastSeenAt: at(0) }, at(15)).kind).toBe('extend');
  });

  it('closes at the last sign of life after a longer silence, never at the moment it noticed', () => {
    const step = stepFor({ startedAt: at(0), lastSeenAt: at(10) }, at(26));
    expect(step).toEqual({ kind: 'restart', closeAt: at(10) });
  });

  it('ignores a sign of life older than what it already has', () => {
    expect(stepFor({ startedAt: at(0), lastSeenAt: at(10) }, at(5)).kind).toBe('ignore');
  });

  it('glues gaps under 15 minutes into one stretch and splits on longer ones', () => {
    const times = [0, 5, 19, 33, 47, 120, 125, 300].map(at);
    expect(stretchesOf(times)).toEqual([
      { startedAt: at(0), endedAt: at(47) },
      { startedAt: at(120), endedAt: at(125) },
      { startedAt: at(300), endedAt: at(300) },
    ]);
  });

  it('a gap of exactly 15 minutes is still the same stretch', () => {
    expect(stretchesOf([at(0), at(15), at(30)])).toEqual([{ startedAt: at(0), endedAt: at(30) }]);
  });

  it('counts overlapping stretches once', () => {
    expect(
      unionMinutes([
        { start: at(0), end: at(60) },
        { start: at(30), end: at(90) },
        { start: at(120), end: at(150) },
        { start: at(200), end: at(190) },
      ]),
    ).toBe(120);
  });
});

const WAITER_ROLE = 'role-waiter';
const CASHIER_ROLE = 'role-cashier';
const ROLES: Record<string, { name: string }> = { [WAITER_ROLE]: { name: 'WAITER' }, [CASHIER_ROLE]: { name: 'CASHIER' } };

/** Just enough of Prisma for the tracker, over an array. */
function fakePrisma() {
  const rows: any[] = [];
  const match = (r: any, w: any = {}) =>
    Object.entries(w).every(([k, v]: [string, any]) => {
      if (v && typeof v === 'object' && !(v instanceof Date)) {
        if ('in' in v) return v.in.includes(r[k]);
        if ('lte' in v) return r[k] <= v.lte;
        if ('gte' in v) return r[k] >= v.gte;
      }
      return r[k] === v || (v === null && r[k] == null);
    });
  const sp = {
    rows,
    findFirst: async ({ where, orderBy }: any) => {
      const hits = rows.filter((r) => match(r, where));
      if (orderBy?.startedAt === 'desc') hits.sort((a, b) => b.startedAt - a.startedAt);
      return hits[0] ?? null;
    },
    findMany: async ({ where }: any) => rows.filter((r) => match(r, where)),
    create: async ({ data }: any) => {
      const row = { id: randomUUID(), endedAt: null, deletedAt: null, replacesId: null, ...data };
      rows.push(row);
      return row;
    },
    update: async ({ where, data }: any) => Object.assign(rows.find((r) => r.id === where.id), data),
    updateMany: async ({ where, data }: any) => {
      const hits = rows.filter((r) => match(r, where));
      hits.forEach((r) => Object.assign(r, data));
      return { count: hits.length };
    },
  };
  return {
    staffPresence: sp,
    role: {
      findUnique: async ({ where }: any) => ROLES[where.id] ?? null,
    },
    $executeRawUnsafe: async (sql: string, a: any, b: any, c: any, d: any) => {
      if (sql.includes("source = 'auto'")) {
        for (const r of rows)
          if (r.source === 'auto' && !r.endedAt && !r.deletedAt && (r.lastSeenAt < a || r.startedAt < d) && !b.includes(r.id)) {
            const cap = new Date(r.startedAt.getTime() + c);
            r.endedAt = r.lastSeenAt < cap ? r.lastSeenAt : cap;
            r.lastSeenAt = r.endedAt;
          }
      } else {
        for (const r of rows)
          if (r.source === 'manual' && !r.endedAt && !r.deletedAt && r.startedAt < b) {
            r.endedAt = new Date(r.startedAt.getTime() + a);
          }
      }
      return 0;
    },
  };
}

describe('PresenceTracker (card #171)', () => {
  let prisma: ReturnType<typeof fakePrisma>;
  let tracker: PresenceTracker;
  const rows = () => prisma.staffPresence.rows;

  beforeEach(() => {
    prisma = fakePrisma();
    tracker = new PresenceTracker(prisma as any);
  });

  it('one stretch for many requests, written by the sweep', async () => {
    await Promise.all([tracker.seen(U, B, at(0)), tracker.seen(U, B, at(0)), tracker.seen(U, B, at(1))]);
    await tracker.seen(U, B, at(10));
    expect(rows()).toHaveLength(1);
    expect(rows()[0].lastSeenAt).toEqual(at(0));
    await tracker.sweep(at(11));
    expect(rows()[0]).toMatchObject({ source: 'auto', startedAt: at(0), lastSeenAt: at(10), endedAt: null });
    // Less than five minutes moved: not written yet, every write is an outbox entry.
    await tracker.seen(U, B, at(12));
    await tracker.sweep(at(13));
    expect(rows()[0].lastSeenAt).toEqual(at(10));
  });

  it('a stretch whose row went away (box re-bound) is forgotten, not fatal', async () => {
    await tracker.seen(U, B, at(0));
    rows().length = 0;
    await tracker.seen(U, B, at(6));
    await expect(tracker.sweep(at(7))).resolves.toBeUndefined();
    await tracker.seen(U, B, at(8));
    expect(rows()).toHaveLength(1);
  });

  it('closes a silent stretch at the last sign of life', async () => {
    await tracker.seen(U, B, at(0));
    await tracker.seen(U, B, at(10));
    await tracker.sweep(at(10 + 16));
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toMatchObject({ endedAt: at(10), lastSeenAt: at(10) });
    await tracker.seen(U, B, at(70));
    expect(rows()).toHaveLength(2);
    expect(rows()[1]).toMatchObject({ startedAt: at(70), endedAt: null });
  });

  it('a socket that stays connected keeps the person present with no requests', async () => {
    await tracker.socketConnected('s1', U, B, WAITER_ROLE, at(0));
    for (let m = 1; m <= 60; m++) await tracker.sweep(at(m));
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toMatchObject({ endedAt: null, lastSeenAt: at(60) });
    tracker.socketDisconnected('s1', at(61));
    await tracker.sweep(at(62));
    await tracker.sweep(at(61 + 16));
    expect(rows()[0]).toMatchObject({ endedAt: at(61) });
  });

  it('picks up an open stretch left by a restart, and closes one nobody tracks', async () => {
    rows().push({ id: randomUUID(), branchId: B, userId: U, source: 'auto', startedAt: at(0), lastSeenAt: at(30), endedAt: null, deletedAt: null, replacesId: null });
    const other = { id: randomUUID(), branchId: B, userId: 'u2', source: 'auto', startedAt: at(0), lastSeenAt: at(5), endedAt: null, deletedAt: null, replacesId: null };
    rows().push(other);
    await tracker.seen(U, B, at(35));
    await tracker.sweep(at(36));
    expect(rows()).toHaveLength(2);
    expect(rows()[0]).toMatchObject({ lastSeenAt: at(35), endedAt: null });
    expect(other.endedAt).toEqual(at(5));
  });

  it('stops extending a stretch the cafe admin corrected, and leaves the correction alone', async () => {
    await tracker.seen(U, B, at(0));
    const auto = rows()[0];
    rows().push({ id: randomUUID(), branchId: B, userId: U, source: 'edited', replacesId: auto.id, startedAt: at(0), lastSeenAt: at(5), endedAt: at(5), deletedAt: null, note: 'ушёл раньше' });
    await tracker.seen(U, B, at(8));
    await tracker.sweep(at(9));
    expect(auto.endedAt).toEqual(at(8));
    await tracker.seen(U, B, at(10));
    expect(rows().filter((r) => r.source === 'auto')).toHaveLength(2);
    expect(rows()[1]).toMatchObject({ source: 'edited', endedAt: at(5) });
  });

  it('«Пришёл» is idempotent and «Ушёл» closes everything open', async () => {
    const a = await tracker.checkIn(U, B, at(0));
    const b = await tracker.checkIn(U, B, at(1));
    expect(b.id).toBe(a.id);
    await tracker.seen(U, B, at(2));
    await tracker.checkOut(U, at(30));
    expect(rows().every((r) => r.endedAt)).toBe(true);
    expect(rows().find((r) => r.source === 'manual').endedAt).toEqual(at(30));
  });

  it('after «Ушёл» the app still running does not open a new stretch until a real absence', async () => {
    await tracker.seen(U, B, at(0));
    await tracker.checkOut(U, at(10));
    await tracker.seen(U, B, at(12));
    await tracker.seen(U, B, at(20));
    expect(rows()).toHaveLength(1);
    await tracker.seen(U, B, at(20 + 16));
    expect(rows()).toHaveLength(2);
  });

  it('closes a «Пришёл» nobody closed after 16 hours', async () => {
    await tracker.checkIn(U, B, at(0));
    await tracker.sweep(new Date(at(0).getTime() + MANUAL_MAX_MS + 60_000));
    expect(rows()[0].endedAt).toEqual(new Date(at(0).getTime() + MANUAL_MAX_MS));
  });

  // Review 30 Nov 2026: a till signed in for three days was 72 hours of one day.
  it('only the waiter app counts: a till or a console signed in all day is not presence', async () => {
    await tracker.socketConnected('till', 'cashier', B, CASHIER_ROLE, at(0));
    tracker.touch('cashier', B, CASHIER_ROLE, at(1));
    tracker.touch(U, B, WAITER_ROLE, at(1));
    await new Promise((r) => setImmediate(r));
    for (let m = 2; m <= 30; m++) await tracker.sweep(at(m));
    expect(rows().map((r) => r.userId)).toEqual([U]);
    expect(await tracker.counts('no-such-role')).toBe(false);
  });

  it('a socket that disconnects before its role is known is not kept', async () => {
    const pending = tracker.socketConnected('s1', U, B, WAITER_ROLE, at(0));
    tracker.socketDisconnected('s1', at(0));
    await pending;
    expect(tracker.connectedUsers().size).toBe(0);
  });

  it('a device left signed in for days is one 16-hour stretch, and nothing reopens while it stays', async () => {
    const H = 60;
    await tracker.socketConnected('s1', U, B, WAITER_ROLE, at(0));
    for (let m = 1; m <= 72 * H; m += 5) await tracker.sweep(at(m));
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toMatchObject({ startedAt: at(0), endedAt: at(16 * H) });
    // The device goes quiet for longer than the gap, then the waiter comes back.
    tracker.socketDisconnected('s1', at(72 * H));
    await tracker.sweep(at(72 * H + 1));
    await tracker.seen(U, B, at(72 * H + 20));
    expect(rows()).toHaveLength(2);
    expect(rows()[1]).toMatchObject({ startedAt: at(72 * H + 20), endedAt: null });
  });

  // Re-review 30 Nov 2026: after a restart the device left signed in got another 16 hours.
  it('the hold after 16 hours survives a box restart while the device keeps talking', async () => {
    const H = 60;
    await tracker.socketConnected('s1', U, B, WAITER_ROLE, at(0));
    for (let m = 1; m <= 20 * H; m += 5) await tracker.sweep(at(m));
    expect(rows()).toHaveLength(1);
    // The hold keeps the capped row's last sign of life current (ended_at stays at the cap).
    expect(rows()[0].endedAt).toEqual(at(16 * H));
    expect(at(20 * H).getTime() - rows()[0].lastSeenAt.getTime()).toBeLessThanOrEqual(PRESENCE_GAP_MS);
    // The box restarts; the phone reconnects at once and keeps talking.
    const again = new PresenceTracker(prisma as any);
    await again.socketConnected('s2', U, B, WAITER_ROLE, at(20 * H + 2));
    for (let m = 20 * H + 3; m <= 30 * H; m += 5) await again.sweep(at(m));
    expect(rows()).toHaveLength(1);
    // Quiet for longer than the gap, then back: a new stretch.
    again.socketDisconnected('s2', at(30 * H));
    await again.sweep(at(30 * H + 1));
    const third = new PresenceTracker(prisma as any);
    await third.seen(U, B, at(30 * H + 20));
    expect(rows()).toHaveLength(2);
  });

  it('a stretch left open past 16 hours by a restart is closed at 16 hours', async () => {
    const old = { id: randomUUID(), branchId: B, userId: 'u2', source: 'auto', startedAt: at(0), lastSeenAt: at(40 * 60), endedAt: null, deletedAt: null, replacesId: null };
    rows().push(old);
    await tracker.sweep(at(40 * 60 + 1));
    expect(old.endedAt).toEqual(at(16 * 60));
  });

  it('the rules apply the cap too', () => {
    const every5 = Array.from({ length: 24 * 12 }, (_, i) => at(i * 5));
    expect(stretchesOf(every5)).toEqual([{ startedAt: at(0), endedAt: at(16 * 60) }]);
    expect(AUTO_MAX_MS).toBe(16 * 60 * 60_000);
  });

  it('the gap is the rule from the card', () => {
    expect(PRESENCE_GAP_MS).toBe(15 * 60_000);
  });
});

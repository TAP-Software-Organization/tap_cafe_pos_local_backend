import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../common/prisma/prisma.service';
import { staffRolesByUser } from '../../common/staff-roles';
import { PresenceTracker } from './presence-tracker.service';
import { AUTO_MAX_MS, mergeSpans, PRESENCE_GAP_MS, unionMinutes } from './presence-rules';

const ymdIn = (tz: string, at: Date) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);

export interface OnShift {
  userId: string;
  name: string;
  phone: string | null;
  /** Start of the stretch they are in now. */
  since: string;
  lastSeenAt: string;
  /** auto = seen by presence, manual = pressed «Пришёл». */
  source: 'auto' | 'manual';
  /** Коды ролей в филиале (с 1.1.28): «Айна · Официант» на полоске «На смене». */
  roles: string[];
}

/** Reads of `staff_presence` for the box's own screens. */
@Injectable()
export class StaffPresenceService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tracker: PresenceTracker,
  ) {}

  /**
   * «Кто сейчас на смене»: everyone with an open stretch that is not silent
   * past the gap and that the cafe admin has not corrected away.
   */
  async onShift(branchId: string, now = new Date()): Promise<OnShift[]> {
    const rows = await this.prisma.$queryRawUnsafe<
      { user_id: string; started_at: Date; last_seen_at: Date; source: 'auto' | 'manual'; username: string | null; phone: string | null }[]
    >(
      `SELECT p.user_id::text, p.started_at, p.last_seen_at, p.source, u.username, u.phone
         FROM staff_presence p
         LEFT JOIN users u ON u.id = p.user_id
        WHERE p.branch_id = $1::uuid
          AND p.ended_at IS NULL AND p.deleted_at IS NULL
          AND p.source IN ('auto', 'manual')
          AND NOT EXISTS (SELECT 1 FROM staff_presence r WHERE r.replaces_id = p.id)
          -- Past its 16 hours a stretch no longer counts, so it is not «на смене» either.
          AND p.started_at > $2::timestamptz
        ORDER BY p.started_at`,
      branchId,
      new Date(now.getTime() - AUTO_MAX_MS),
    );
    const byUser = new Map<string, OnShift>();
    for (const r of rows) {
      const mem = r.source === 'auto' ? this.tracker.tracked(r.user_id) : null;
      const lastSeen = mem && mem.lastSeenAt > r.last_seen_at ? mem.lastSeenAt : r.last_seen_at;
      if (r.source === 'auto' && now.getTime() - lastSeen.getTime() > PRESENCE_GAP_MS) continue;
      const prev = byUser.get(r.user_id);
      if (prev) {
        if (lastSeen.toISOString() > prev.lastSeenAt) prev.lastSeenAt = lastSeen.toISOString();
        if (r.source === 'manual') prev.source = 'manual';
        continue;
      }
      byUser.set(r.user_id, {
        userId: r.user_id,
        name: r.username || r.phone || '—',
        phone: r.phone,
        since: r.started_at.toISOString(),
        lastSeenAt: lastSeen.toISOString(),
        source: r.source,
        roles: [],
      });
    }
    const people = [...byUser.values()];
    const roles = await staffRolesByUser(this.prisma, branchId, people.map((p) => p.userId));
    for (const p of people) p.roles = roles.get(p.userId) ?? [];
    return people;
  }

  /** One person's own state: are they on shift, since when, and minutes today. */
  async me(userId: string, now = new Date()) {
    const open = await this.prisma.staffPresence.findMany({
      where: {
        userId,
        endedAt: null,
        deletedAt: null,
        source: { in: ['auto', 'manual'] },
        startedAt: { gte: new Date(now.getTime() - AUTO_MAX_MS) },
      },
      orderBy: { startedAt: 'asc' },
    });
    const mem = this.tracker.tracked(userId);
    const live = open.filter((r) => {
      if (r.source === 'manual') return true;
      const seen = mem && mem.lastSeenAt > r.lastSeenAt ? mem.lastSeenAt : r.lastSeenAt;
      return now.getTime() - seen.getTime() <= PRESENCE_GAP_MS;
    });
    // Today in the branch's own zone; a stretch belongs to the day it started.
    const branch = await this.prisma.branch.findFirst({ select: { timezone: true } });
    const tz = branch?.timezone || 'Asia/Ashgabat';
    const today = ymdIn(tz, now);
    // What the cafe admin's table counts: every row nobody replaced and that is
    // not deleted — the admin's own corrections and additions included, and a
    // deleted correction still hiding the box row it replaced.
    const recent = await this.prisma.staffPresence.findMany({
      where: { userId, startedAt: { gte: new Date(now.getTime() - 36 * 3_600_000) } },
    });
    const replaced = new Set(
      (await this.prisma.staffPresence.findMany({ where: { replacesId: { in: recent.map((r) => r.id) } }, select: { replacesId: true } })).map(
        (r) => r.replacesId,
      ),
    );
    const endOf = (r: (typeof recent)[number]) => {
      const end =
        r.endedAt ?? (r.source === 'manual' ? now : mem && mem.lastSeenAt > r.lastSeenAt ? mem.lastSeenAt : r.lastSeenAt);
      if (r.source === 'edited') return end;
      const cap = new Date(r.startedAt.getTime() + AUTO_MAX_MS);
      return end < cap ? end : cap;
    };
    // Merged first, then by the day each shift started — exactly the cloud's
    // rule: a «Пришёл» at 00:05 inside a shift begun at 23:50 is yesterday's.
    const shifts = mergeSpans(
      recent.filter((r) => !replaced.has(r.id) && !r.deletedAt).map((r) => ({ start: r.startedAt, end: endOf(r) })),
    );
    const minutes = unionMinutes(shifts.filter((sh) => ymdIn(tz, sh.start) === today));
    return {
      onShift: live.length > 0,
      since: live[0]?.startedAt.toISOString() ?? null,
      manual: live.some((r) => r.source === 'manual'),
      todayMinutes: Math.round(minutes),
    };
  }
}

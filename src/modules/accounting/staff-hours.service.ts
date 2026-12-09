import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../common/prisma/prisma.service';
import { startOfDayIn } from '../reports/zoned-day';
import { BOX_MAX_MS, daysOf, EDGE_MS, effectiveRows, monthGrid, realMonth, ymdIn, type PresenceRow } from './staff-hours';

/** An open box stretch still counts as «на смене» this long after its last sign of life (as the cloud). */
const ON_SHIFT_SILENCE_MS = 21 * 60_000;

/**
 * «Рабочее время» by month, read-only — the cloud's StaffHoursService.month
 * (apps/gateway/src/modules/cafe/staff-hours.service.ts), copied so that
 * «Зарплата» on the box pays the same hours as the cabinet. Corrections are
 * written in the cabinet and reach the box with sync (staff_presence).
 */
@Injectable()
export class StaffHoursService {
  constructor(private readonly prisma: PrismaService) {}

  /** `month` is YYYY-MM; without one, the current month on the branch's clock. */
  async month(branchId: string, month?: string, now = new Date()) {
    const w = await this.window(branchId, month, now);
    const { tz, start, end } = w;
    month = w.month;
    const rows = await this.rowsIn(branchId, start, end);
    const effective = effectiveRows(rows);
    const grid = monthGrid(effective, tz, month, now);
    const people = await this.people(branchId, [...grid.keys()]);
    const onShift = new Set(
      effective
        .filter(
          (r) =>
            !r.endedAt &&
            // A box row past its 16 hours no longer counts, so it is not «на смене» either.
            now.getTime() - r.startedAt.getTime() <= BOX_MAX_MS &&
            (r.source === 'manual' || now.getTime() - r.lastSeenAt.getTime() <= ON_SHIFT_SILENCE_MS),
        )
        .map((r) => r.userId),
    );
    const staff = people.map((p) => {
      const g = grid.get(p.userId) ?? { days: {}, total: 0 };
      return { ...p, onShift: onShift.has(p.userId), days: g.days, totalMinutes: g.total };
    });
    staff.sort((a, b) => b.totalMinutes - a.totalMinutes || a.name.localeCompare(b.name));
    return { month, timezone: tz, days: daysOf(month), staff };
  }

  private async window(branchId: string, month: string | undefined, now: Date) {
    const b = await this.prisma.branch.findUnique({ where: { id: branchId }, select: { timezone: true } });
    if (!b) throw new NotFoundException('Branch not found');
    const tz = b.timezone || 'Asia/Ashgabat';
    // The month the cafe is in, not the one UTC is in: until 05:00 on the 1st
    // in Ashgabat, UTC is still in the previous month.
    month = month || ymdIn(tz, now).slice(0, 7);
    if (!realMonth(month)) throw new BadRequestException('Month is YYYY-MM');
    const [y, m] = month.split('-').map(Number);
    const next = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
    const start = startOfDayIn(tz, new Date(`${month}-01T12:00:00Z`), 0);
    const end = startOfDayIn(tz, new Date(`${next}-01T12:00:00Z`), 0);
    return { tz, start, end, month };
  }

  /**
   * Rows that started in the window or within {@link EDGE_MS} of it (so a
   * shift crossing the month's edge is merged whole; monthGrid keeps only the
   * shifts that start in the month), and every correction of one of them
   * wherever the correction moved it: a stretch dragged into the previous
   * month must still hide its original here.
   */
  private async rowsIn(branchId: string, monthStart: Date, monthEnd: Date) {
    const start = new Date(monthStart.getTime() - EDGE_MS);
    const end = new Date(monthEnd.getTime() + EDGE_MS);
    const rows = await this.prisma.staffPresence.findMany({
      where: { branchId, startedAt: { gte: start, lt: end } },
      orderBy: { startedAt: 'asc' },
    });
    const have = new Set(rows.map((r) => r.id));
    const corrections = await this.prisma.staffPresence.findMany({
      where: { branchId, replacesId: { in: rows.map((r) => r.id) } },
    });
    for (const c of corrections) if (!have.has(c.id)) rows.push(c);
    // A correction moved out of the window still hides its original, but its
    // own hours belong to the month it now starts in.
    return rows.map((r) => (have.has(r.id) ? r : { ...r, deletedAt: r.deletedAt ?? new Date(0) })) as (PresenceRow & {
      note: string | null;
      editedBy: string | null;
    })[];
  }

  /** Staff of this branch (its own roles, and company-wide ones of its tenant), plus anyone in `extra`. */
  private async people(branchId: string, extra: string[], only = false) {
    const rows = await this.prisma.$queryRaw<{ user_id: string; username: string | null; phone: string; roles: string[] | null }[]>`
      WITH b AS (SELECT tenant_id FROM branches WHERE id = ${branchId}::uuid)
      SELECT u.id::text AS user_id, u.username, u.phone,
             array_remove(array_agg(DISTINCT r.name) FILTER (
               WHERE ur.is_active AND (ur.branch_id = ${branchId}::uuid OR (ur.branch_id IS NULL AND ur.tenant_id = (SELECT tenant_id FROM b)))
             ), NULL) AS roles
        FROM users u
        LEFT JOIN user_roles ur ON ur.user_id = u.id
        LEFT JOIN roles r ON r.id = ur.role_id
       WHERE NOT u.is_platform_user
         -- Only this cafe's people: an id from the URL must not read another
         -- company's name and phone.
         AND u.tenant_id = (SELECT tenant_id FROM b)
         AND (
           u.id = ANY(${extra}::uuid[])
           OR (${!only} AND u.is_active AND EXISTS (
             SELECT 1 FROM user_roles x
              WHERE x.user_id = u.id AND x.is_active
                AND (x.branch_id = ${branchId}::uuid OR (x.branch_id IS NULL AND x.tenant_id = (SELECT tenant_id FROM b)))
           ))
         )
       GROUP BY u.id`;
    return rows.map((r) => ({ userId: r.user_id, name: r.username || r.phone, phone: r.phone, roles: r.roles ?? [] }));
  }
}

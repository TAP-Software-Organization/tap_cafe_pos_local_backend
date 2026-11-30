import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { PrismaService } from '../../common/prisma/prisma.service';
import { detached } from '../../common/detached';
import {
  AUTO_MAX_MS,
  capOf,
  isOver,
  MANUAL_MAX_MS,
  PRESENCE_FLUSH_MS,
  PRESENCE_GAP_MS,
  PRESENCE_ROLES,
  PRESENCE_SWEEP_MS,
  stepFor,
} from './presence-rules';

/** How long the tracker trusts what it read about a role. */
const ROLE_CACHE_MS = 10 * 60_000;

/** One person's open `auto` stretch, as this process knows it. */
interface Tracked {
  id: string;
  branchId: string;
  startedAt: Date;
  lastSeenAt: Date;
  /** What `last_seen_at` in the row says; behind `lastSeenAt` until the next sweep. */
  writtenSeenAt: Date;
}

/**
 * Рабочее время (card #171): turns signs of life into `staff_presence` rows.
 *
 * Signs of life come from two places the box already has:
 *   - {@link AuthGuard}: every request that carries a staff token;
 *   - {@link RealtimeGateway}: a socket signed in as a person. While it stays
 *     connected the person counts as present, request or not — the sweep
 *     below sees it once a minute.
 * Both only for a token whose role is in {@link PRESENCE_ROLES} (the waiter
 * app): a till or a console stays signed in all day whoever is at it. And a
 * stretch stops at 16 hours ({@link AUTO_MAX_MS}); after that nothing opens
 * again until the device has been quiet for a whole gap.
 *
 * Writes are cheap on purpose: every write is a sync outbox entry. A request
 * only touches memory; the row is created when a stretch opens, and its
 * `last_seen_at` is written by the sweep at most every 5 minutes, and exactly
 * when the stretch closes. A busy waiter's hundred requests an hour are one
 * row and about twelve small updates.
 *
 * The box owns `auto` and `manual` rows; it never writes an `edited` one, and
 * never changes a row the cafe admin corrected (the correction is its own row
 * naming this one in `replaces_id`). When the sweep sees a correction of the
 * stretch it is still extending, it closes that stretch and lets the next
 * sign of life open a fresh one, so the admin's times stand and nothing after
 * them is lost.
 */
@Injectable()
export class PresenceTracker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PresenceTracker.name);
  private readonly everyMs = Number(process.env.PRESENCE_SWEEP_MS ?? PRESENCE_SWEEP_MS);

  /** userId → open stretch, or null when we looked and there is none. */
  private readonly open = new Map<string, Tracked | null>();
  /** One promise chain per person, so two requests at once open one stretch. */
  private readonly queue = new Map<string, Promise<unknown>>();
  /** socketId → who it is signed in as. */
  private readonly sockets = new Map<string, { userId: string; branchId: string }>();
  /**
   * userId → last sign of life after «Ушёл», or after a stretch hit its 16
   * hours; auto tracking waits for a real absence before opening another.
   */
  private readonly checkedOut = new Map<string, Date>();
  /**
   * userId → the stretch that hit its 16 hours while the device kept talking.
   * Its `last_seen_at` keeps being written (every 5 minutes, past `ended_at`)
   * so a restarted box knows the device never went quiet and does not hand
   * it another 16 hours.
   */
  private readonly held = new Map<string, { id: string; written: Date }>();
  /** socketId → still connected while its role is being looked up. */
  private readonly pending = new Set<string>();
  /** roleId → does it count, and until when we believe it. */
  private readonly roles = new Map<string, { counts: boolean; until: number }>();
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly prisma: PrismaService) {}

  onModuleInit(): void {
    this.timer = setInterval(() => detached(this.logger, 'presence sweep', this.sweep()), this.everyMs);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** A request said this person is here. Never throws, never makes the request wait. */
  touch(userId: string | undefined, branchId: string | undefined, roleId: string | undefined, at = new Date()): void {
    if (!userId || !branchId || !roleId) return;
    detached(
      this.logger,
      'presence',
      this.counts(roleId).then((ok) => (ok ? this.seen(userId, branchId, at) : undefined)),
    );
  }

  /** Resolves once the socket is either tracked or known not to count; callers need not wait. */
  socketConnected(socketId: string, userId: string, branchId: string, roleId: string, at = new Date()): Promise<void> {
    this.pending.add(socketId);
    const work = this.counts(roleId).then(async (ok) => {
      // Gone already, or not a waiter: nothing to keep.
      if (!this.pending.delete(socketId) || !ok) return;
      this.sockets.set(socketId, { userId, branchId });
      await this.seen(userId, branchId, at);
    });
    detached(this.logger, 'presence', work);
    return work.catch(() => undefined);
  }

  socketDisconnected(socketId: string, at = new Date()): void {
    this.pending.delete(socketId);
    const who = this.sockets.get(socketId);
    this.sockets.delete(socketId);
    // Going away is the last sign of life, and the most exact one we get.
    if (who) detached(this.logger, 'presence', this.seen(who.userId, who.branchId, at));
  }

  /** Is this role's presence counted? Read once, then from memory for ten minutes. */
  async counts(roleId: string): Promise<boolean> {
    const hit = this.roles.get(roleId);
    if (hit && hit.until > Date.now()) return hit.counts;
    const role = await this.prisma.role.findUnique({ where: { id: roleId }, select: { name: true } });
    const counts = !!role && PRESENCE_ROLES.has(role.name);
    this.roles.set(roleId, { counts, until: Date.now() + ROLE_CACHE_MS });
    return counts;
  }

  /** Who has a socket open right now. */
  connectedUsers(): Set<string> {
    return new Set([...this.sockets.values()].map((s) => s.userId));
  }

  /** The open auto stretch of this person as of now, from memory. */
  tracked(userId: string): { startedAt: Date; lastSeenAt: Date } | null {
    const t = this.open.get(userId);
    return t ? { startedAt: t.startedAt, lastSeenAt: t.lastSeenAt } : null;
  }

  /** Apply one sign of life. Exposed for tests; callers use {@link touch}. */
  seen(userId: string, branchId: string, at: Date): Promise<void> {
    return this.serial(userId, async () => {
      // First, so a stretch capped before a restart puts its hold back.
      const cur = this.open.has(userId) ? this.open.get(userId)! : await this.load(userId, at);
      const out = this.checkedOut.get(userId);
      if (out) {
        // «Ушёл» was pressed and the app is still talking to us. Until it has
        // been quiet for a whole gap, that is the same person on their way out.
        if (at.getTime() - out.getTime() <= PRESENCE_GAP_MS) {
          if (at > out) this.checkedOut.set(userId, at);
          return;
        }
        this.checkedOut.delete(userId);
        this.held.delete(userId);
      }

      const step = stepFor(cur, at);
      switch (step.kind) {
        case 'ignore':
          return;
        case 'extend':
          cur!.lastSeenAt = at;
          return;
        case 'cap':
          // 16 hours without a real absence: a device left signed in. Close
          // the stretch there and wait for quiet before opening another.
          await this.close(cur!, step.closeAt);
          this.checkedOut.set(userId, at);
          this.held.set(userId, { id: cur!.id, written: step.closeAt });
          return;
        case 'restart':
          await this.close(cur!, step.closeAt);
          await this.start(userId, branchId, at);
          return;
        case 'open':
          await this.start(userId, branchId, at);
          return;
      }
    });
  }

  /**
   * «Пришёл»: a stretch the person opened themselves. Idempotent — a second
   * press while one is open returns that one.
   */
  async checkIn(userId: string, branchId: string, at = new Date()) {
    return this.serial(userId, async () => {
      this.checkedOut.delete(userId);
      this.held.delete(userId);
      const existing = await this.prisma.staffPresence.findFirst({
        where: { userId, source: 'manual', endedAt: null, deletedAt: null },
        orderBy: { startedAt: 'desc' },
      });
      if (existing) return existing;
      return this.prisma.staffPresence.create({
        data: { branchId, userId, startedAt: at, lastSeenAt: at, source: 'manual' },
      });
    });
  }

  /**
   * «Ушёл»: closes whatever this person has open, now, and keeps the app that
   * is still running from opening a new stretch until it has been quiet for a
   * whole gap.
   */
  async checkOut(userId: string, at = new Date()): Promise<{ closed: number }> {
    return this.serial(userId, async () => {
      let closed = 0;
      const cur = this.open.has(userId) ? this.open.get(userId)! : await this.load(userId, at);
      if (cur) {
        await this.close(cur, at > cur.lastSeenAt ? at : cur.lastSeenAt);
        closed++;
      }
      const manual = await this.prisma.staffPresence.updateMany({
        where: { userId, source: 'manual', endedAt: null, deletedAt: null, startedAt: { lte: at } },
        data: { endedAt: at, lastSeenAt: at },
      });
      closed += manual.count;
      this.checkedOut.set(userId, at);
      return { closed };
    });
  }

  /**
   * Once a minute: sockets still connected count as present, what moved is
   * written, silent stretches are closed, and stretches the admin corrected
   * stop being extended.
   */
  async sweep(now = new Date()): Promise<void> {
    for (const s of new Map([...this.sockets.values()].map((v) => [v.userId, v])).values()) {
      await this.seen(s.userId, s.branchId, now);
    }

    const replaced = await this.replacedIds([...this.open.values()].flatMap((t) => (t ? [t.id] : [])));

    for (const [userId] of [...this.open]) {
      await this.serial(userId, async () => {
        const t = this.open.get(userId);
        if (!t) {
          this.open.delete(userId);
          return;
        }
        if (isOver(t, now) || replaced.has(t.id)) {
          await this.close(t, capOf(t, t.lastSeenAt));
        } else if (now.getTime() - t.startedAt.getTime() > AUTO_MAX_MS) {
          // Past 16 hours with no new sign of life yet: close it at the cap,
          // and keep a device that turns up within the gap from reopening.
          const end = capOf(t, t.lastSeenAt);
          await this.close(t, end);
          this.checkedOut.set(userId, t.lastSeenAt);
          this.held.set(userId, { id: t.id, written: end });
        } else if (t.lastSeenAt.getTime() - t.writtenSeenAt.getTime() >= PRESENCE_FLUSH_MS) {
          // updateMany, not update: a box re-bound under us has wiped the row,
          // and a throw here would stop the sweep for everyone, every minute.
          const { count } = await this.prisma.staffPresence.updateMany({
            where: { id: t.id, endedAt: null },
            data: { lastSeenAt: t.lastSeenAt },
          });
          if (count === 0) this.open.delete(userId);
          else t.writtenSeenAt = t.lastSeenAt;
        }
      });
    }

    // Devices still talking after their 16 hours: keep the capped row's last
    // sign of life current, so the hold survives a restart; drop it once quiet.
    for (const [userId, h] of [...this.held]) {
      await this.serial(userId, async () => {
        const last = this.checkedOut.get(userId);
        if (!last || now.getTime() - last.getTime() > PRESENCE_GAP_MS) {
          this.held.delete(userId);
          return;
        }
        if (last.getTime() - h.written.getTime() < PRESENCE_FLUSH_MS) return;
        const { count } = await this.prisma.staffPresence.updateMany({ where: { id: h.id }, data: { lastSeenAt: last } });
        if (count === 0) this.held.delete(userId);
        else h.written = last;
      });
    }

    const tracking = [...this.open.values()].flatMap((t) => (t ? [t.id] : []));
    // Stretches nobody in this process is tracking — the box restarted, or the
    // power went — end where the last thing we wrote says they did, and never
    // past 16 hours after they started.
    await this.prisma.$executeRawUnsafe(
      `UPDATE staff_presence
          SET ended_at = LEAST(last_seen_at, started_at + make_interval(secs => $3::int / 1000.0)),
              last_seen_at = LEAST(last_seen_at, started_at + make_interval(secs => $3::int / 1000.0)),
              updated_at = now()
        WHERE source = 'auto' AND ended_at IS NULL AND deleted_at IS NULL
          AND (last_seen_at < $1::timestamptz
               OR started_at < $4::timestamptz)
          AND NOT (id = ANY($2::uuid[]))`,
      new Date(now.getTime() - PRESENCE_GAP_MS),
      tracking,
      AUTO_MAX_MS,
      new Date(now.getTime() - AUTO_MAX_MS),
    );
    // A «Пришёл» nobody closed.
    await this.prisma.$executeRawUnsafe(
      `UPDATE staff_presence
          SET ended_at = started_at + make_interval(secs => $1::int / 1000.0),
              last_seen_at = GREATEST(last_seen_at, started_at + make_interval(secs => $1::int / 1000.0)),
              updated_at = now()
        WHERE source = 'manual' AND ended_at IS NULL AND deleted_at IS NULL
          AND started_at < $2::timestamptz`,
      MANUAL_MAX_MS,
      new Date(now.getTime() - MANUAL_MAX_MS),
    );
  }

  // ---------------------------------------------------------------- internals

  private async load(userId: string, at: Date): Promise<Tracked | null> {
    const row = await this.prisma.staffPresence.findFirst({
      where: { userId, source: 'auto', endedAt: null, deletedAt: null },
      orderBy: { startedAt: 'desc' },
    });
    if (!row) {
      // Nothing open. If the last stretch ended at its 16-hour cap and the
      // device was still talking within the gap (the hold writes that into
      // `last_seen_at`), the hold was on when the box went down: keep it.
      const last = await this.prisma.staffPresence.findFirst({
        where: { userId, source: 'auto', deletedAt: null },
        orderBy: { startedAt: 'desc' },
      });
      if (
        last?.endedAt &&
        last.endedAt.getTime() - last.startedAt.getTime() === AUTO_MAX_MS &&
        at.getTime() - last.lastSeenAt.getTime() <= PRESENCE_GAP_MS &&
        !this.checkedOut.has(userId)
      ) {
        this.checkedOut.set(userId, last.lastSeenAt);
        this.held.set(userId, { id: last.id, written: last.lastSeenAt });
      }
    }
    const t = row
      ? {
          id: row.id,
          branchId: row.branchId,
          startedAt: row.startedAt,
          lastSeenAt: row.lastSeenAt,
          writtenSeenAt: row.lastSeenAt,
        }
      : null;
    this.open.set(userId, t);
    return t;
  }

  private async start(userId: string, branchId: string, at: Date): Promise<void> {
    const row = await this.prisma.staffPresence.create({
      data: { branchId, userId, startedAt: at, lastSeenAt: at, source: 'auto' },
    });
    this.open.set(userId, { id: row.id, branchId, startedAt: at, lastSeenAt: at, writtenSeenAt: at });
  }

  private async close(t: Tracked, at: Date): Promise<void> {
    const capped = capOf(t, at);
    const end = capped < t.startedAt ? t.startedAt : capped;
    await this.prisma.staffPresence.updateMany({
      where: { id: t.id, endedAt: null },
      data: { endedAt: end, lastSeenAt: end },
    });
    for (const [userId, v] of this.open) if (v?.id === t.id) this.open.set(userId, null);
  }

  private async replacedIds(ids: string[]): Promise<Set<string>> {
    if (!ids.length) return new Set();
    const rows = await this.prisma.staffPresence.findMany({
      where: { replacesId: { in: ids } },
      select: { replacesId: true },
    });
    return new Set(rows.map((r) => r.replacesId!).filter(Boolean));
  }

  private serial<T>(userId: string, work: () => Promise<T>): Promise<T> {
    const prev = this.queue.get(userId) ?? Promise.resolve();
    const next = prev.then(work, work);
    const settled = next.then(
      () => undefined,
      () => undefined,
    );
    this.queue.set(userId, settled);
    void settled.then(() => {
      if (this.queue.get(userId) === settled) this.queue.delete(userId);
    });
    return next;
  }
}

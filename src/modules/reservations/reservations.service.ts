import { OrderJournalService } from '../order-journal/order-journal.service';
import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service';
import dayjs from 'dayjs';
import timezonePlugin from 'dayjs/plugin/timezone';
import utcPlugin from 'dayjs/plugin/utc';

import { httpFail } from '../../common/utils/http-fail';

dayjs.extend(utcPlugin);
dayjs.extend(timezonePlugin);

import { RequestContext } from '../../common/types/request-context';
import { OrderEventsService } from '../realtime/order-events.service';
import { TablesService } from '../tables/tables.service';
import { PreordersService } from './preorders.service';
import { OrdersService } from '../orders/orders.service';
import { AddItemDto } from '../orders/dto/add-item.dto';
import {
  LAST_SEATING_MINUTES,
  bookingSlotProblem,
  sanitizeSpecialDays,
} from '../settings/opening-hours';
import {
  CancelReservationDto,
  CreateReservationDto,
  ReservationQueryDto,
  UpdateReservationDto,
} from './dto/reservation.dto';

/// What the booking card on the orders screen carries: how many are expected
/// today, and how many of those nobody has answered yet.
export interface ReservationCounts {
  today: number;
  pending: number;
}

const RESERVATION_INCLUDE = {
  table: { select: { id: true, name: true } },
  customer: { select: { id: true, fullName: true, phone: true } },
  /// The food ordered ahead of the visit, when there is any. The till has to
  /// see it before it says yes: a booking for two with nine dishes behind it
  /// is a different answer from a booking for two.
  order: {
    select: {
      id: true,
      orderNumber: true,
      orderStatus: true,
      total: true,
      sentAt: true,
      items: {
        where: { cancelledAt: null },
        select: {
          id: true,
          nameSnapshot: true,
          nameRuSnapshot: true,
          nameTmSnapshot: true,
          quantity: true,
          totalPrice: true,
          note: true,
        },
        orderBy: [{ roundNumber: 'asc' }, { sortOrder: 'asc' }],
      },
    },
  },
} satisfies Prisma.ReservationInclude;

/// Statuses a booking can still be worked on from. The rest are history.
const OPEN_STATUSES = ['PENDING', 'CONFIRMED'] as const;

@Injectable()
export class ReservationsService {
  private readonly logger = new Logger(ReservationsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly events: OrderEventsService,
    private readonly tables: TablesService,
    private readonly preorders: PreordersService,
    private readonly journal: OrderJournalService,
    private readonly orders: OrdersService,
  ) {}

  /// Предзаказ к брони с кассы: дописать блюда, снять строки. Кухня получит
  /// их, когда гостей посадят (Расул, 10 Dec 2026).
  async changePreorder(ctx: RequestContext, id: string, add: AddItemDto[], remove: string[]) {
    const booking = await this.findOwned(id, ctx.branchId);
    this.requireOpen(booking);
    const orderId = await this.orders.changeBookingPreorder(
      ctx,
      {
        status: booking.status,
        orderId: booking.orderId,
        customerName: booking.customerNameSnapshot ?? booking.customer?.fullName ?? null,
        customerPhone: booking.customerPhoneSnapshot ?? booking.customer?.phone ?? null,
        guestsCount: booking.guestsCount ?? null,
      },
      add,
      remove,
    );
    const updated = await this.prisma.reservation.update({
      where: { id },
      data: { orderId },
      include: RESERVATION_INCLUDE,
    });
    await this.announce(updated, 'RESERVATION_UPDATED');
    return this.present(await this.findOwned(id, ctx.branchId));
  }

  /// The book, oldest booking first. Defaults to everything from the start of
  /// today: yesterday's dinner is not what a floor is working on, and a book
  /// that opens on last month is a book nobody reads.
  async list(ctx: RequestContext, query: ReservationQueryDto) {
    const from = query.from ? new Date(query.from) : startOfToday();
    const where: Prisma.ReservationWhereInput = {
      branchId: ctx.branchId,
      reservedFor: {
        gte: from,
        ...(query.to ? { lte: new Date(query.to) } : {}),
      },
      ...(query.status ? { status: query.status } : {}),
    };

    const rows = await this.prisma.reservation.findMany({
      where,
      include: RESERVATION_INCLUDE,
      orderBy: [{ reservedFor: 'asc' }, { createdAt: 'asc' }],
    });
    return rows.map((row) => this.present(row));
  }

  async counts(branchId: string): Promise<ReservationCounts> {
    const [today, pending] = await Promise.all([
      this.prisma.reservation.count({
        where: {
          branchId,
          status: { in: [...OPEN_STATUSES] },
          reservedFor: { gte: startOfToday(), lt: startOfTomorrow() },
        },
      }),
      // Unanswered, whatever day it is for: a booking for Saturday that nobody
      // has confirmed is exactly what this number is for.
      this.prisma.reservation.count({
        where: {
          branchId,
          status: 'PENDING',
          reservedFor: { gte: startOfToday() },
        },
      }),
    ]);
    return { today, pending };
  }

  /// Someone rang the cafe. Taken at the till, so it is confirmed the moment
  /// it is written: the person who took it is the person who decides.
  /// A booking outside the hours the cafe keeps is one nobody will be there
  /// for. The guest apps ought to offer only real slots, but a booking also
  /// arrives from a waiter's tablet and over sync, and the server is the only
  /// place that sees all three.
  ///
  /// Judged in the branch's own timezone: the stored instant is UTC, and a
  /// cafe in Ashgabat closing at 23:00 closes at 18:00 UTC.
  private async requireWithinOpeningHours(branchId: string, reservedFor: Date) {
    const branch = await this.prisma.branch.findUnique({
      where: { id: branchId },
      select: {
        timezone: true,
        specialDays: true,
        lastSeatingMinutes: true,
        branchHours: {
          select: { weekday: true, opensAt: true, closesAt: true, isClosed: true },
        },
      },
    });
    if (!branch) return;

    // `acceptsReservations` and `bookingHorizonDays` are deliberately not
    // checked here. On the server they guard the *guest* booking form — "not
    // taking bookings online", "up to 90 days ahead" — and this endpoint is
    // the staff one. A manager taking a banquet for a holiday six months off,
    // on a day the cafe has closed its online form, is doing their job.
    // The console still edits both, because the branch row syncs and the
    // guest site is what reads them.

    // The same function the server answers the guest site with, so a slot
    // the web refuses is not one a waiter's tablet quietly accepts. It reads
    // every range of the day, honours the holidays, and keeps the last
    // seating clear of closing time; with no hours filled in at all it says
    // nothing, which is how this branch behaved before any of it existed.
    const problem = bookingSlotProblem(
      branch.branchHours,
      reservedFor,
      branch.timezone || 'Asia/Ashgabat',
      branch.lastSeatingMinutes ?? LAST_SEATING_MINUTES,
      sanitizeSpecialDays(branch.specialDays),
    );
    if (problem) httpFail(400, problem);
  }

  async create(ctx: RequestContext, dto: CreateReservationDto) {
    if (dto.tableId) await this.requireTable(dto.tableId, ctx.branchId);
    await this.requireWithinOpeningHours(ctx.branchId, new Date(dto.reservedFor));

    const created = await this.prisma.reservation.create({
      data: {
        branchId: ctx.branchId,
        tableId: dto.tableId ?? null,
        customerNameSnapshot: dto.customerName,
        customerPhoneSnapshot: dto.customerPhone,
        guestsCount: dto.guestsCount ?? 2,
        durationMinutes: dto.durationMinutes ?? 90,
        reservedFor: new Date(dto.reservedFor),
        notes: dto.notes ?? null,
        status: 'CONFIRMED',
        createdBy: ctx.userId,
      },
      include: RESERVATION_INCLUDE,
    });

    await this.announce(created, 'RESERVATION_UPDATED');
    return created;
  }

  async update(ctx: RequestContext, id: string, dto: UpdateReservationDto) {
    const booking = await this.findOwned(id, ctx.branchId);
    this.requireOpen(booking);
    if (dto.tableId) await this.requireTable(dto.tableId, ctx.branchId);
    // Moving a booking has to clear the same bar as making one, or the rule
    // is one edit away from being nothing.
    if (dto.reservedFor) {
      await this.requireWithinOpeningHours(ctx.branchId, new Date(dto.reservedFor));
    }

    const updated = await this.prisma.reservation.update({
      where: { id },
      data: {
        ...(dto.tableId !== undefined ? { tableId: dto.tableId } : {}),
        ...(dto.reservedFor ? { reservedFor: new Date(dto.reservedFor) } : {}),
        ...(dto.guestsCount ? { guestsCount: dto.guestsCount } : {}),
        ...(dto.durationMinutes ? { durationMinutes: dto.durationMinutes } : {}),
        ...(dto.customerName ? { customerNameSnapshot: dto.customerName } : {}),
        ...(dto.customerPhone ? { customerPhoneSnapshot: dto.customerPhone } : {}),
        ...(dto.notes !== undefined ? { notes: dto.notes } : {}),
      },
      include: RESERVATION_INCLUDE,
    });

    await this.announce(updated, 'RESERVATION_UPDATED');
    return this.present(updated);
  }

  /// The floor has looked at the room and there is space.
  async confirm(ctx: RequestContext, id: string) {
    const booking = await this.findOwned(id, ctx.branchId);
    if (booking.status === 'CONFIRMED') return booking;
    this.requireOpen(booking);

    const confirmed = await this.prisma.reservation.update({
      where: { id },
      data: { status: 'CONFIRMED' },
      include: RESERVATION_INCLUDE,
    });
    // Saying yes to the booking says yes to the food that came with it. The
    // kitchen still waits for the hour.
    await this.preorders.accept(booking);
    await this.journal.recordAfter(ctx, {
      action: 'reservation.confirmed',
      order: booking.order ? { id: booking.order.id, orderNumber: booking.order.orderNumber } : null,
      details: { reservationId: id, table: booking.table?.name ?? null, guest: booking.customer?.fullName ?? null },
    });
    await this.announce(confirmed, 'RESERVATION_UPDATED');
    return this.present(await this.findOwned(id, ctx.branchId));
  }

  /// Turned down, or cancelled by the guest. The reason is kept with the
  /// booking rather than in a log nobody at the till can read.
  async cancel(ctx: RequestContext, id: string, dto: CancelReservationDto) {
    const booking = await this.findOwned(id, ctx.branchId);
    this.requireOpen(booking);

    const cancelled = await this.prisma.reservation.update({
      where: { id },
      data: {
        status: 'CANCELLED',
        notes: appendNote(booking.notes, dto.reason),
      },
      include: RESERVATION_INCLUDE,
    });
    // The table is only held while a booking is live, so letting one go
    // releases it.
    await this.releaseTable(booking.tableId);
    // Food ordered ahead of a booking nobody is coming to is food nobody
    // ordered.
    await this.preorders.cancel(booking, dto.reason ?? 'Бронь отменена');
    await this.journal.recordAfter(ctx, {
      action: 'reservation.cancelled',
      order: booking.order ? { id: booking.order.id, orderNumber: booking.order.orderNumber } : null,
      details: { reservationId: id, table: booking.table?.name ?? null, guest: booking.customer?.fullName ?? null, reason: dto.reason ?? null },
    });
    await this.announce(cancelled, 'RESERVATION_UPDATED');
    return this.present(await this.findOwned(id, ctx.branchId));
  }

  /// The guests have arrived and are at the table.
  ///
  /// Their order is opened the usual way, at the table — a booking is what
  /// held the seats, not a bill, and pretending otherwise would put an empty
  /// order on every table an hour before anyone sat down.
  async seat(ctx: RequestContext, id: string) {
    const booking = await this.findOwned(id, ctx.branchId);
    this.requireOpen(booking);
    if (!booking.tableId) {
      httpFail(400, 'Give the booking a table before seating it');
    }

    const seated = await this.prisma.reservation.update({
      where: { id },
      data: { status: 'SEATED' },
      include: RESERVATION_INCLUDE,
    });
    // The table first, then the kitchen: a ticket printed a moment later has
    // somewhere to send the food.
    await this.preorders.takeTheTable(booking.orderId, booking.tableId);
    await this.tables.markOccupied(booking.tableId);
    // They are at the table: the hour has come, whatever the booking said.
    await this.preorders.sendNow(booking);
    await this.journal.recordAfter(ctx, {
      action: 'reservation.seated',
      order: booking.order ? { id: booking.order.id, orderNumber: booking.order.orderNumber } : null,
      details: { reservationId: id, table: booking.table?.name ?? null, guest: booking.customer?.fullName ?? null },
    });
    await this.announce(seated, 'RESERVATION_UPDATED');
    return this.present(await this.findOwned(id, ctx.branchId));
  }

  /// Nobody came.
  async noShow(ctx: RequestContext, id: string) {
    const booking = await this.findOwned(id, ctx.branchId);
    this.requireOpen(booking);

    const missed = await this.prisma.reservation.update({
      where: { id },
      data: { status: 'NO_SHOW' },
      include: RESERVATION_INCLUDE,
    });
    await this.releaseTable(booking.tableId);
    await this.preorders.cancel(booking, 'Гость не пришёл');
    await this.journal.recordAfter(ctx, {
      action: 'reservation.no_show',
      order: booking.order ? { id: booking.order.id, orderNumber: booking.order.orderNumber } : null,
      details: { reservationId: id, table: booking.table?.name ?? null, guest: booking.customer?.fullName ?? null },
    });
    await this.announce(missed, 'RESERVATION_UPDATED');
    return this.present(missed);
  }


  /// A booking as the till reads it: the row, plus when the kitchen will hear
  /// about the food attached to it.
  ///
  /// Always null since 6 Dec 2026: the kitchen hears at seating, not at an
  /// hour. The field stays so a till that reads it is not surprised.
  private present<T extends { reservedFor: Date; order: { orderStatus: string; sentAt: Date | null } | null }>(
    booking: T,
  ): T & { preorderDueAt: string | null } {
    return { ...booking, preorderDueAt: null };
  }

  /// Tell the till, with the numbers its card carries.
  ///
  /// Public because a booking that arrives by replication is announced the
  /// same way — see SyncedReservationsService.
  async announce(
    booking: { id: string; branchId: string },
    type: 'RESERVATION_CREATED' | 'RESERVATION_UPDATED',
  ): Promise<void> {
    const full = await this.prisma.reservation.findUnique({
      where: { id: booking.id },
      include: RESERVATION_INCLUDE,
    });
    await this.events.reservationChanged(
      booking.branchId,
      type,
      full ? this.present(full) : full,
      await this.counts(booking.branchId),
    );
  }

  private async findOwned(id: string, branchId: string) {
    const booking = await this.prisma.reservation.findUnique({
      where: { id },
      include: RESERVATION_INCLUDE,
    });
    if (!booking || booking.branchId !== branchId) {
      throw new NotFoundException('Reservation not found');
    }
    return booking;
  }

  private requireOpen(booking: { status: string }): void {
    if (!OPEN_STATUSES.includes(booking.status as (typeof OPEN_STATUSES)[number])) {
      httpFail(400, `This booking is already ${booking.status.toLowerCase()}`);
    }
  }

  private async requireTable(tableId: string, branchId: string): Promise<void> {
    const table = await this.prisma.diningTable.findUnique({
      where: { id: tableId },
      include: { hall: true },
    });
    if (!table || table.hall.branchId !== branchId) {
      httpFail(400, 'tableId does not belong to this branch');
    }
    if (await this.tables.isGone(tableId)) httpFail(400, 'Этот стол удалён — выберите другой');
    // A table pushed into a banquet is not a table anyone can be seated at on
    // its own — the party sitting there is at the head table.
    if (table!.parentTableId) {
      httpFail(400, 'That table is joined to another one');
    }
  }

  /// Give a table back if the booking was the only thing holding it.
  private async releaseTable(tableId: string | null): Promise<void> {
    if (!tableId) return;
    await this.tables.releaseIfNoActiveOrders(tableId);
  }
}

function startOfToday(): Date {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate());
}

function startOfTomorrow(): Date {
  const start = startOfToday();
  return new Date(start.getFullYear(), start.getMonth(), start.getDate() + 1);
}

/// Keeps whatever the booking already said and adds the reason under it.
function appendNote(existing: string | null, reason?: string | null): string | null {
  const trimmed = reason?.trim();
  if (!trimmed) return existing;
  return existing ? `${existing}\n${trimmed}` : trimmed;
}

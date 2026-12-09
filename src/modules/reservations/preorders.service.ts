import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service';
import { AutoPrintService } from '../kitchen/auto-print.service';
import { KitchenService } from '../kitchen/kitchen.service';
import { OrderEventsService } from '../realtime/order-events.service';

/// What the printer and the announcement need off a preorder.
const PREORDER_INCLUDE = {
  items: {
    where: { cancelledAt: null },
    include: {
      extras: { select: { nameSnapshot: true } },
      comboSlots: {
        select: {
          nameSnapshot: true,
          options: { select: { nameSnapshot: true } },
        },
      },
    },
    orderBy: [{ roundNumber: 'asc' }, { sortOrder: 'asc' }],
  },
} satisfies Prisma.OrderInclude;

/// A booking, as much of it as this service needs.
interface BookingRef {
  id: string;
  branchId: string;
  tableId: string | null;
  orderId: string | null;
  reservedFor: Date;
}

/// How far back the backstop looks for a seated booking whose food never
/// went out. A day is enough for any restart; older bookings are history and
/// must not start printing the day a box is updated.
const SEATED_LOOKBACK_MS = 24 * 3600_000;

/// The food a guest ordered ahead of a booking.
///
/// A preorder is priced and created on the remote server when the booking is
/// made, and reaches us by replication as a PENDING dine-in order that the
/// booking points at. Three things have to happen to it that a walk-in order
/// never needs:
///
///   * the till accepting the booking accepts the food with it,
///   * cancelling the booking cancels the food,
///   * and the kitchen is not told until the guests sit down.
///
/// Rasul, 6 Dec 2026: the ticket must come out when the guests are seated,
/// not before. It used to go out a quarter of an hour before the booking —
/// and, because accepting the booking already agreed its lines, the
/// auto-printer's sweep printed it within two minutes of the till saying yes.
/// Now the lines are agreed only at seating, and the ticket goes out through
/// the same auto-printer as every other order: one paper per station in the
/// printer's language, the pass and the bar as routed, printed exactly once.
@Injectable()
export class PreordersService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PreordersService.name);

  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly autoPrint: AutoPrintService,
    private readonly events: OrderEventsService,
    private readonly kitchen: KitchenService,
  ) {}

  onModuleInit(): void {
    // Backstop only: a booking seated on the remote reaches us by sync and is
    // sent from there; this catches one whose send a restart interrupted.
    this.timer = setInterval(() => {
      this.sweep().catch((e) => this.logger.warn(`preorder sweep: ${e}`));
    }, 60_000);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /// The till said yes to the booking, so it has said yes to the food.
  ///
  /// The order stays out of the kitchen — accepting a booking is not the
  /// moment to start cooking — but it stops being a request nobody answered.
  /// Its lines stay unagreed: an agreed, unprinted line is exactly what the
  /// auto-printer prints, so agreeing them here printed the ticket at once.
  async accept(booking: BookingRef): Promise<void> {
    const order = await this.load(booking.orderId);
    if (!order || order.orderStatus !== 'PENDING') return;

    // Deliberately no table. The food becomes a table's when the guests sit
    // down; until then it belongs to the booking, which knows its own table.
    const updated = await this.prisma.order.update({
      where: { id: order.id },
      data: { orderStatus: 'OPEN' },
      include: PREORDER_INCLUDE,
    });
    await this.events.orderChanged(updated, 'ORDER_UPDATED', updated);
  }

  /// The booking is off, so the food is off with it.
  async cancel(booking: BookingRef, reason: string): Promise<void> {
    const order = await this.load(booking.orderId);
    if (!order) return;
    if (order.orderStatus === 'CANCELLED' || order.orderStatus === 'CLOSED') return;

    const cancelled = await this.prisma.order.update({
      where: { id: order.id },
      data: {
        orderStatus: 'CANCELLED',
        cancelledAt: new Date(),
        cancelledReason: reason,
      },
      include: PREORDER_INCLUDE,
    });
    // Тикет мог уже уйти на раздачу: снимаем и строки, иначе они останутся
    // «готовится» навсегда.
    await this.kitchen.stopItemsForCancelledOrder(cancelled.id);
    await this.events.orderChanged(cancelled, 'ORDER_UPDATED', cancelled);
    // A ticket may already be on the pass; the kitchen re-reads and drops it.
    this.events.kitchenQueueChanged(cancelled.branchId, cancelled.id);
  }

  /// The guests sat down, so the food is a table's now — the first moment it
  /// is. Read off the booking at this instant, so a booking moved between
  /// tables while it waited lands on the table it ended up with.
  async takeTheTable(orderId: string | null, tableId: string): Promise<void> {
    const order = await this.load(orderId);
    if (!order) return;
    // The food was called off but the guests came anyway: they get a table,
    // the cancelled order does not — it is not waiting on anyone.
    if (order.orderStatus === 'CANCELLED' || order.orderStatus === 'CLOSED') return;
    if (order.tableId === tableId) return;

    const seated = await this.prisma.order.update({
      where: { id: order.id },
      data: { tableId },
      include: PREORDER_INCLUDE,
    });
    await this.events.orderChanged(seated, 'ORDER_UPDATED', seated);
  }

  /// The guests are here: the kitchen starts now.
  ///
  /// Safe to call more than once — from the till's seat button, from a
  /// booking seated on the remote arriving by sync, and from the backstop.
  /// Only food never sent is agreed and handed to the auto-printer, which
  /// prints a line only while it has no printedAt.
  async sendNow(booking: BookingRef): Promise<void> {
    const order = await this.load(booking.orderId);
    if (!order) return;
    if (order.sentAt) return;
    if (order.orderStatus !== 'PENDING' && order.orderStatus !== 'OPEN') return;
    if (order.orderStatus === 'PENDING') await this.accept(booking);

    await this.prisma.orderItem.updateMany({
      where: { orderId: order.id, lockedAt: null, cancelledAt: null },
      data: { lockedAt: new Date() },
    });
    await this.autoPrint.flush(order.id);
    this.logger.log(`preorder ${order.orderNumber} sent to the kitchen at seating`);
  }

  /// A booking seated on the remote (the cafe admin) reaches us by sync.
  /// Seat it here too: the table, then the kitchen.
  async seatedElsewhere(booking: BookingRef & { status: string }): Promise<void> {
    if (booking.status !== 'SEATED' || !booking.orderId) return;
    const order = await this.load(booking.orderId);
    if (!order || order.sentAt) return;
    if (booking.tableId) await this.takeTheTable(booking.orderId, booking.tableId);
    await this.sendNow(booking);
  }

  /// Seated bookings whose food has not gone out — a send a restart cut short.
  async sweep(): Promise<void> {
    const bookings = await this.prisma.reservation.findMany({
      where: {
        status: 'SEATED',
        orderId: { not: null },
        reservedFor: { gte: new Date(Date.now() - SEATED_LOOKBACK_MS) },
        order: { orderStatus: { in: ['PENDING', 'OPEN'] }, sentAt: null },
      },
      select: {
        id: true,
        branchId: true,
        tableId: true,
        orderId: true,
        reservedFor: true,
        status: true,
      },
    });

    for (const booking of bookings) await this.seatedElsewhere(booking);
  }

  private async load(orderId: string | null) {
    if (!orderId) return null;
    return this.prisma.order.findUnique({
      where: { id: orderId },
      include: PREORDER_INCLUDE,
    });
  }
}

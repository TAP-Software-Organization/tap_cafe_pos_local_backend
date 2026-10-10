import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service';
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

/// The food a guest ordered ahead of a booking.
///
/// A preorder is priced and created on the remote server when the booking is
/// made, and reaches us by replication as a PENDING dine-in order that the
/// booking points at. Three things have to happen to it that a walk-in order
/// never needs:
///
///   * the till accepting the booking accepts the food with it,
///   * cancelling the booking cancels the food,
///   * and the kitchen is not told until the guests are nearly at the door.
///
/// The last one is the whole point of the delay. A booking for eight in the
/// evening that reached the pass at lunchtime is a steak cooked six hours
/// early and thrown away.
@Injectable()
export class PreordersService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PreordersService.name);

  /// How long before the booking the kitchen hears about it. Long enough to
  /// cook, short enough that the food is not sitting on the pass going cold.
  readonly leadMinutes = Number(process.env.PREORDER_KITCHEN_LEAD_MINUTES ?? 15);

  /// When the kitchen will be told about a booking at this hour.
  ///
  /// The till shows this on the booking card, so it is answered here rather
  /// than worked out again on the tablet: the lead is an environment variable,
  /// and a card doing its own arithmetic would keep saying 19:45 after someone
  /// moved it to half an hour.
  dueAt(reservedFor: Date): Date {
    return new Date(reservedFor.getTime() - this.leadMinutes * 60_000);
  }

  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly kitchen: KitchenService,
    private readonly events: OrderEventsService,
  ) {}

  onModuleInit(): void {
    // A minute is finer than any kitchen needs and cheap: the query reads a
    // handful of today's confirmed bookings.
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
  /// moment to start cooking — but it stops being a request nobody answered,
  /// and it takes the table the booking holds.
  async accept(booking: BookingRef): Promise<void> {
    const order = await this.load(booking.orderId);
    if (!order || order.orderStatus !== 'PENDING') return;

    // Deliberately no table. Saying yes to a booking for tonight used to put
    // its order on the table there and then, so a table booked at ten in the
    // morning read as taken for the rest of the day — and a booking moved to
    // another table afterwards left the order sitting on the first one. The
    // food becomes a table's when the guests sit down; until then it belongs
    // to the booking, which knows its own table.
    // Locking the lines is what accepting the booking means for the kitchen.
    // Without it the order went to SENT_TO_KITCHEN with sentAt stamped — the
    // box believed it had told the kitchen — while the pass showed nothing at
    // all, because an unlocked line is one nobody has agreed to yet and the
    // queue leaves those out. Measured: ticket count 0 on a confirmed booking.
    const updated = await this.prisma.$transaction(async (tx) => {
      await tx.orderItem.updateMany({
        where: { orderId: order.id, lockedAt: null },
        data: { lockedAt: new Date() },
      });
      return tx.order.update({
        where: { id: order.id },
        data: { orderStatus: 'OPEN' },
        include: PREORDER_INCLUDE,
      });
    });
    await this.events.orderChanged(updated, 'ORDER_UPDATED', updated);

    // A booking confirmed inside the lead window has no time to wait for the
    // next sweep.
    await this.sendIfDue(booking, updated);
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
    //
    // Nothing here about the table already being this one, or about there
    // being no table at all: seating happens once (the second press is
    // refused as "that booking is not open") and it is refused outright
    // without a table, so neither state can reach this.
    if (order.orderStatus === 'CANCELLED' || order.orderStatus === 'CLOSED') return;

    const seated = await this.prisma.order.update({
      where: { id: order.id },
      data: { tableId },
      include: PREORDER_INCLUDE,
    });
    await this.events.orderChanged(seated, 'ORDER_UPDATED', seated);
  }

  /// The guests are here. Whatever the clock says, the kitchen starts now.
  async sendNow(booking: BookingRef): Promise<void> {
    const order = await this.load(booking.orderId);
    if (!order) return;
    if (order.orderStatus === 'PENDING') {
      await this.accept(booking);
    }
    const fresh = await this.load(booking.orderId);
    if (fresh) await this.send(fresh);
  }

  /// Every confirmed booking whose hour has nearly come, sent to the kitchen.
  async sweep(): Promise<void> {
    const due = new Date(Date.now() + this.leadMinutes * 60_000);
    const bookings = await this.prisma.reservation.findMany({
      where: {
        status: { in: ['CONFIRMED', 'SEATED'] },
        orderId: { not: null },
        reservedFor: { lte: due },
        order: { orderStatus: 'OPEN' },
      },
      select: {
        id: true,
        branchId: true,
        tableId: true,
        orderId: true,
        reservedFor: true,
      },
    });

    for (const booking of bookings) {
      const order = await this.load(booking.orderId);
      if (order) await this.send(order);
    }
  }

  private async sendIfDue(
    booking: BookingRef,
    order: Awaited<ReturnType<PreordersService['load']>>,
  ): Promise<void> {
    if (!order) return;
    const due = booking.reservedFor.getTime() - this.leadMinutes * 60_000;
    if (Date.now() >= due) await this.send(order);
  }

  /// The same move a waiter makes on a walk-in order, minus the request
  /// context: the ticket prints, the screens re-read, the floor is told.
  private async send(
    order: NonNullable<Awaited<ReturnType<PreordersService['load']>>>,
  ): Promise<void> {
    if (order.orderStatus !== 'OPEN' || order.items.length === 0) return;

    const sent = await this.prisma.order.update({
      where: { id: order.id },
      data: { orderStatus: 'SENT_TO_KITCHEN', sentAt: new Date() },
      include: PREORDER_INCLUDE,
    });

    // Best-effort, exactly like a waiter's ticket: a printer out of paper must
    // not keep the food off the screens.
    this.kitchen.printOrderTickets(sent).catch(() => undefined);
    this.events.kitchenQueueChanged(sent.branchId, sent.id);
    await this.events.orderChanged(sent, 'ORDER_UPDATED', sent);
    this.logger.log(`preorder ${sent.orderNumber} sent to the kitchen`);
  }

  private async load(orderId: string | null) {
    if (!orderId) return null;
    return this.prisma.order.findUnique({
      where: { id: orderId },
      include: PREORDER_INCLUDE,
    });
  }
}

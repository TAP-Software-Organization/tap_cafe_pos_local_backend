import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service';
import { RealtimeGateway } from './realtime.gateway';

/// Orders that sit on no table, counted per kind: how many are on the go, and
/// how many of those still want the cashier.
///
/// `pending` counts orders nobody has taken yet — an order still in PENDING,
/// or one with a line no one has accepted. The second half is what an order
/// arriving over sync looks like: it lands already OPEN, because on the
/// server that took it the order is finished and paid, yet none of its lines
/// has been accepted here. Counting by order status alone missed exactly the
/// orders the card exists to announce.
export interface TableLessCounts {
  DELIVERY: { active: number; pending: number };
  TAKEAWAY: { active: number; pending: number };
  /// «Персонал» (8 дек 2026). Старая касса лишний ключ не читает.
  STAFF: { active: number; pending: number };
}

/// The dish an event is about, named in every language the order captured.
///
/// `changedItemName` stays the English snapshot so nothing that already reads
/// it breaks; the other two ride alongside for clients that know the language
/// their user is in. Without them a waiter with a Russian phone was told
/// "Cappuccino is ready".
export const changedItem = (item: {
  nameSnapshot: string;
  nameRuSnapshot?: string | null;
  nameTmSnapshot?: string | null;
}) => ({
  changedItemName: item.nameSnapshot,
  changedItemNameRu: item.nameRuSnapshot ?? null,
  changedItemNameTm: item.nameTmSnapshot ?? null,
});

export type OrderEventType =
  | 'NEW_ORDER_PENDING'
  | 'ORDER_UPDATED'
  | 'GUEST_ITEMS_ADDED'
  // Told apart from ORDER_UPDATED on purpose: status moving along is routine,
  // but a dish being taken off or rewritten is something the waiter carrying
  // it has to hear about.
  | 'ORDER_ITEM_CANCELLED'
  | 'ORDER_ITEM_CHANGED'
  // The other direction: someone has asked for a dish to come off and the
  // money decision is the cashier's. Nobody is coming to the till to say so,
  // so the console has to raise it on its own.
  | 'ORDER_ITEM_CANCEL_REQUESTED'
  // The kitchen's own news: a dish is up. The floor has to hear it without
  // anyone walking out to say so.
  | 'ORDER_ITEM_READY'
  // A delivery order's courier leg moved — assigned, accepted, rejected, on the
  // road, delivered. The assignment happens here or on the remote dashboard and
  // the courier acts on the remote; either way the delivery board wants to know.
  | 'DELIVERY_UPDATED';

/// Who hears about an order, and what the kitchen hears.
///
/// This lives outside OrdersService because the kitchen answers back — a dish
/// marked ready has to reach the floor the same way a dish sent to the kitchen
/// reaches the screen. Both modules push through here rather than one calling
/// into the other.
@Injectable()
export class OrderEventsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly realtime: RealtimeGateway,
  ) {}

  /// Tell the floor and the till that an order moved.
  ///
  /// The admin re-fetches on any event and only rings for NEW_ORDER_PENDING,
  /// which is why staff edits are sent as ORDER_UPDATED: the cashier's list
  /// stays current without an alert for work a waiter is already doing.
  async orderChanged(
    order: {
      branchId: string;
      tableId: string | null;
      /// Whose order it is. A waiter hears about the order they are serving
      /// even when the table is not in their section — and a takeaway has no
      /// table to be assigned to at all, so without this they heard nothing
      /// about their own order and had to pull the list down by hand.
      servedBy?: string | null;
      createdBy?: string | null;
      /// Стол, с планшета которого заказали «с собой» или доставку. Сам заказ
      /// за стол не садится (tableId пуст), но официанты этого стола должны
      /// о нём узнать (Расул, 11 Dec 2026).
      fromTableId?: string | null;
    },
    type: OrderEventType,
    payload: unknown,
  ): Promise<void> {
    // Everyone whose section the party is sitting in. A banquet spans several
    // tables and the order hangs off the head one, so a waiter whose table was
    // pushed into it would otherwise hear nothing about the guests in front of
    // them.
    const sectionTableId = order.tableId ?? order.fromTableId ?? null;
    const assignedWaiterIds = sectionTableId
      ? (
          await this.prisma.waiterTableAssignment.findMany({
            where: {
              OR: [
                { tableId: sectionTableId },
                { table: { parentTableId: sectionTableId } },
              ],
            },
            select: { waiterId: true },
          })
        ).map((a) => a.waiterId)
      : [];

    const deskStaffIds = (
      await this.prisma.userRole.findMany({
        where: {
          branchId: order.branchId,
          isActive: true,
          role: { isActive: true, name: { in: ['CASHIER', 'BRANCH_ADMIN'] } },
          user: { isActive: true },
        },
        select: { userId: true },
      })
    ).map((r) => r.userId);

    // «Готово» должен услышать тот, кто понесёт блюдо (Расул, 10 Dec 2026).
    // Стол без закреплённого официанта — заказ открыла касса, а не официант, —
    // оставлял «готово» без адресата, и блюдо остывало на раздаче. Тогда его
    // слышат все официанты филиала: кто свободен, тот и идёт.
    const floorWaiterIds =
      // И заказ «с собой»/доставка со стола, у которого нет закреплённого
      // официанта: пакет со стола иначе слышала бы одна касса.
      (type === 'ORDER_ITEM_READY' ||
        (type === 'NEW_ORDER_PENDING' && !!order.fromTableId)) &&
      assignedWaiterIds.length === 0
        ? (
            await this.prisma.userRole.findMany({
              where: {
                branchId: order.branchId,
                isActive: true,
                role: { isActive: true, name: 'WAITER' },
                user: { isActive: true },
              },
              select: { userId: true },
            })
          ).map((r) => r.userId)
        : [];

    const recipientIds = [
      ...new Set([
        ...assignedWaiterIds,
        ...floorWaiterIds,
        ...deskStaffIds,
        // The person actually working this order, whoever that is.
        ...[order.servedBy, order.createdBy].filter(
          (id): id is string => typeof id === 'string',
        ),
      ]),
    ];
    if (recipientIds.length === 0) return;
    // The counts ride along. The console showed them by fetching a hundred
    // orders of each table-less kind after every event, to end up with two
    // numbers; one grouped count here costs a fraction of that and arrives
    // with the news it belongs to.
    this.realtime.notifyUsers(recipientIds, {
      type,
      order: payload,
      counts: await this.tableLessCounts(order.branchId),
    });
  }

  /// Tell the till about a booking.
  ///
  /// Same door as an order: the console listens on one socket and tells the
  /// events apart by type, and a booking arriving from a guest at home has to
  /// interrupt exactly as much as an order from one does.
  async reservationChanged(
    branchId: string,
    type: 'RESERVATION_CREATED' | 'RESERVATION_UPDATED',
    reservation: unknown,
    counts: { today: number; pending: number },
  ): Promise<void> {
    const deskStaffIds = (
      await this.prisma.userRole.findMany({
        where: {
          branchId,
          isActive: true,
          role: { isActive: true, name: { in: ['CASHIER', 'BRANCH_ADMIN'] } },
          user: { isActive: true },
        },
        select: { userId: true },
      })
    ).map((r) => r.userId);
    if (deskStaffIds.length === 0) return;

    this.realtime.notifyUsers(deskStaffIds, {
      type,
      reservation,
      reservationCounts: counts,
    });
  }

  /// A waiter has seated guests at a table a booking was holding.
  ///
  /// Not a refusal and not an error: the waiter is standing in the room and
  /// can see whether the guests will be gone in time. But the till and the
  /// manager own the booking, so they hear about it the moment it happens
  /// rather than when the booked guests arrive to a taken table.
  async bookingHoldOverridden(
    branchId: string,
    payload: {
      tableName: string;
      customerName: string;
      reservedFor: Date;
      orderNumber: number | null;
      by: string | null;
    },
  ): Promise<void> {
    const deskStaffIds = (
      await this.prisma.userRole.findMany({
        where: {
          branchId,
          isActive: true,
          role: { isActive: true, name: { in: ['CASHIER', 'BRANCH_ADMIN'] } },
          user: { isActive: true },
        },
        select: { userId: true },
      })
    ).map((r) => r.userId);
    if (deskStaffIds.length === 0) return;

    this.realtime.notifyUsers(deskStaffIds, {
      type: 'TABLE_BOOKING_OVERRIDDEN',
      hold: { ...payload, reservedFor: payload.reservedFor.toISOString() },
    });
  }

  /// Tell every screen in the cafe that the menu moved under it — the till,
  /// the waiter, the kitchen and the tablets on the tables.
  menuChanged(branchId: string): void {
    this.realtime.notifyMenuChanged(branchId);
  }

  /// Nudge every kitchen screen on the branch to re-read its queue.
  ///
  /// Deliberately just a nudge: which items belong to which station is a
  /// routing question the server answers when the screen asks, and a screen
  /// showing one station has no use for an event about another.
  kitchenQueueChanged(branchId: string, orderId: string): void {
    this.realtime.notifyKitchen(branchId, { type: 'KITCHEN_QUEUE_CHANGED', orderId });
  }

  async tableLessCounts(branchId: string): Promise<TableLessCounts> {
    const onTheGo: Prisma.OrderWhereInput = {
      branchId,
      orderType: { in: ['DELIVERY', 'TAKEAWAY', 'STAFF'] },
      orderStatus: { notIn: ['CLOSED', 'CANCELLED'] },
    };

    const [active, unclaimed] = await Promise.all([
      this.prisma.order.groupBy({
        by: ['orderType'],
        where: onTheGo,
        _count: { _all: true },
      }),
      this.prisma.order.groupBy({
        by: ['orderType'],
        where: {
          ...onTheGo,
          OR: [
            { orderStatus: 'PENDING' },
            { items: { some: { lockedAt: null, cancelledAt: null } } },
          ],
        },
        _count: { _all: true },
      }),
    ]);

    const counts: TableLessCounts = {
      DELIVERY: { active: 0, pending: 0 },
      TAKEAWAY: { active: 0, pending: 0 },
      STAFF: { active: 0, pending: 0 },
    };
    for (const row of active) {
      const bucket = counts[row.orderType as keyof TableLessCounts];
      if (bucket) bucket.active = row._count?._all ?? 0;
    }
    for (const row of unclaimed) {
      const bucket = counts[row.orderType as keyof TableLessCounts];
      if (bucket) bucket.pending = row._count?._all ?? 0;
    }
    return counts;
  }
}

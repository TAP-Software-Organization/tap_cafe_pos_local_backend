import { ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../common/prisma/prisma.service';
import { RequestContext } from '../../common/types/request-context';
import { CreateStationDto } from './dto/create-station.dto';
import { UpdateStationDto } from './dto/update-station.dto';
import { KitchenOrderQueryDto } from './dto/kitchen-order-query.dto';
import { buildAmendTicket, buildCancelTicket, buildTicket, sendTicket } from './escpos-printer';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type OrderWithItems = {
  id: string;
  orderNumber: number;
  tableId: string | null;
  branchId: string;
  items: {
    id: string;
    itemType: string;
    nameSnapshot: string;
    quantity: number;
    note: string | null;
    kitchenStationId: string | null;
    extras: { nameSnapshot: string }[];
    comboSlots: { nameSnapshot: string; options: { nameSnapshot: string }[] }[];
  }[];
};

/// What printTicketsFor needs off an order item — narrower than the Prisma
/// row so callers can pass a trimmed query.
export interface TicketItem {
  id: string;
  kitchenStationId: string | null;
  nameSnapshot: string;
  quantity: number;
  note: string | null;
  extras: { nameSnapshot: string }[];
  comboSlots: { nameSnapshot: string; options: { nameSnapshot: string }[] }[];
}

@Injectable()
export class KitchenService {
  private readonly logger = new Logger(KitchenService.name);

  constructor(private readonly prisma: PrismaService) {}

  // ---------------------------------------------------------------------
  // Stations
  // ---------------------------------------------------------------------

  /// Sorted by name so a station keeps its place in the console's list after
  /// an edit — Postgres returns rows in heap order, which shuffles on update.
  /// `dishCount` rides along so the console can warn what a delete detaches.
  async listStations(ctx: RequestContext) {
    const stations = await this.prisma.kitchenStation.findMany({
      where: { branchId: ctx.branchId },
      orderBy: { name: 'asc' },
      include: { _count: { select: { dishes: true } } },
    });
    return stations.map(({ _count, ...station }) => ({
      ...station,
      dishCount: _count.dishes,
    }));
  }

  async createStation(ctx: RequestContext, dto: CreateStationDto) {
    await this.assertNameIsFree(ctx.branchId, dto.name);
    return this.prisma.kitchenStation.create({ data: { branchId: ctx.branchId, ...dto } });
  }

  async updateStation(ctx: RequestContext, id: string, dto: UpdateStationDto) {
    await this.findOwnedStation(id, ctx.branchId);
    if (dto.name !== undefined) {
      await this.assertNameIsFree(ctx.branchId, dto.name, id);
    }
    return this.prisma.kitchenStation.update({ where: { id }, data: dto });
  }

  /// Deleting a station leaves its dishes unrouted (the FK is SET NULL), so
  /// the count comes back with the response — silently unrouting the menu is
  /// worse than saying how much of it just lost its printer.
  async deleteStation(ctx: RequestContext, id: string) {
    await this.findOwnedStation(id, ctx.branchId);
    const detachedDishes = await this.prisma.dish.count({ where: { kitchenStationId: id } });
    const station = await this.prisma.kitchenStation.delete({ where: { id } });
    return { ...station, detachedDishes };
  }

  /// Two stations sharing a name make the dish-routing picker unusable —
  /// there is no way to tell which "Bar" a dish is going to.
  private async assertNameIsFree(branchId: string, name: string, exceptId?: string) {
    const clash = await this.prisma.kitchenStation.findFirst({
      where: {
        branchId,
        name: { equals: name, mode: 'insensitive' },
        ...(exceptId ? { id: { not: exceptId } } : {}),
      },
      select: { id: true },
    });
    if (clash) {
      throw new ConflictException(`A station named "${name}" already exists`);
    }
  }

  private async findOwnedStation(id: string, branchId: string) {
    // A malformed id is a miss, not a crash — Prisma raises P2023 on anything
    // that is not a uuid, which would otherwise surface as a 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('Kitchen station not found');
    const station = await this.prisma.kitchenStation.findUnique({ where: { id } });
    if (!station || station.branchId !== branchId) {
      throw new NotFoundException('Kitchen station not found');
    }
    return station;
  }

  // ---------------------------------------------------------------------
  // Live KDS view
  // ---------------------------------------------------------------------

  listKitchenOrders(ctx: RequestContext, query: KitchenOrderQueryDto) {
    return this.prisma.order.findMany({
      where: {
        branchId: ctx.branchId,
        orderStatus: query.status ? query.status : { in: ['SENT_TO_KITCHEN', 'COOKING', 'READY'] },
      },
      include: {
        items: { include: { extras: true, comboSlots: { include: { options: true } } } },
        table: true,
      },
      orderBy: { sentAt: 'asc' },
    });
  }

  async updateItemStatus(
    ctx: RequestContext,
    itemId: string,
    status: 'PENDING' | 'COOKING' | 'READY' | 'CANCELLED',
  ) {
    const item = await this.prisma.orderItem.findUnique({
      where: { id: itemId },
      include: { order: true },
    });
    if (!item || item.order.branchId !== ctx.branchId) {
      throw new NotFoundException('Order item not found');
    }

    await this.prisma.orderItem.update({ where: { id: itemId }, data: { kitchenStatus: status } });
    await this.syncOrderStatusFromItems(item.orderId);

    return this.prisma.order.findUniqueOrThrow({
      where: { id: item.orderId },
      include: { items: { include: { extras: true, comboSlots: { include: { options: true } } } } },
    });
  }

  /// Rolls each item's kitchenStatus up into the parent order's orderStatus
  /// — first item to start cooking flips the order to COOKING; once every
  /// non-cancelled item is READY, the order flips to READY.
  private async syncOrderStatusFromItems(orderId: string) {
    const order = await this.prisma.order.findUniqueOrThrow({
      where: { id: orderId },
      include: { items: true },
    });
    if (!['SENT_TO_KITCHEN', 'COOKING', 'READY'].includes(order.orderStatus)) return;

    const active = order.items.filter((i) => i.kitchenStatus !== 'CANCELLED');
    if (active.length === 0) return;

    const allReady = active.every((i) => i.kitchenStatus === 'READY');
    const anyCooking = active.some((i) => i.kitchenStatus === 'COOKING' || i.kitchenStatus === 'READY');

    if (allReady && order.orderStatus !== 'READY') {
      await this.prisma.order.update({
        where: { id: orderId },
        data: { orderStatus: 'READY', readyAt: new Date() },
      });
    } else if (!allReady && anyCooking && order.orderStatus === 'SENT_TO_KITCHEN') {
      await this.prisma.order.update({ where: { id: orderId }, data: { orderStatus: 'COOKING' } });
    }
  }

  // ---------------------------------------------------------------------
  // Printing — called by OrdersService right after an order moves to
  // SENT_TO_KITCHEN. Non-blocking: a printer being offline never stops the
  // order transition, it just gets logged.
  // ---------------------------------------------------------------------

  /// Print the given items, grouped by the station each is routed to, and
  /// return the ids that actually made it out. The caller stamps those as
  /// printed; whatever is missing gets retried.
  ///
  /// Two cases count as "nothing to print" rather than a failure, or the order
  /// would sit in a retry loop forever: an item routed to no station at all
  /// (a drink the kitchen never sees), and a station with no printer
  /// configured. Both are logged.
  /// Sends a stop-cooking ticket for one line. Best effort, like every other
  /// print: a station with no printer, or one that is unplugged, must not stop
  /// a waiter from taking a dish off the order.
  async printCancelTicket(
    order: { orderNumber: number; tableId: string | null },
    item: {
      kitchenStationId: string | null;
      nameSnapshot: string;
      quantity: number;
    },
    reason: string,
    note?: string | null,
  ): Promise<void> {
    if (!item.kitchenStationId) return;

    const station = await this.prisma.kitchenStation.findUnique({
      where: { id: item.kitchenStationId },
    });
    if (!station?.printerIp) {
      this.logger.warn(
        `Station "${station?.name ?? item.kitchenStationId}" has no printerIp — ` +
          `cancellation of "${item.nameSnapshot}" not printed`,
      );
      return;
    }

    const table = order.tableId
      ? await this.prisma.diningTable.findUnique({ where: { id: order.tableId } })
      : null;

    const result = await sendTicket(
      station.printerIp,
      station.printerPort,
      buildCancelTicket({
        stationName: station.name,
        orderNumber: order.orderNumber,
        tableLabel: table?.name,
        itemName: item.nameSnapshot,
        quantity: item.quantity,
        reason,
        note,
      }),
    );
    if (!result.success) {
      this.logger.error(
        `Cancellation for "${item.nameSnapshot}" did not reach ${station.name}: ${result.error}`,
      );
    }
  }

  /// Reprints one line at a station because it changed after the original
  /// ticket went out. Best effort, like every other print.
  async printAmendTicket(
    order: { orderNumber: number; tableId: string | null },
    before: { kitchenStationId: string | null; quantity: number },
    after: {
      quantity: number;
      nameSnapshot: string;
      note: string | null;
      extras: { nameSnapshot: string }[];
      comboSlots: { nameSnapshot: string; options: { nameSnapshot: string }[] }[];
    },
  ): Promise<void> {
    if (!before.kitchenStationId) return;

    const station = await this.prisma.kitchenStation.findUnique({
      where: { id: before.kitchenStationId },
    });
    if (!station?.printerIp) {
      this.logger.warn(
        `Station "${station?.name ?? before.kitchenStationId}" has no printerIp — ` +
          `change to "${after.nameSnapshot}" not printed`,
      );
      return;
    }

    const table = order.tableId
      ? await this.prisma.diningTable.findUnique({ where: { id: order.tableId } })
      : null;

    const result = await sendTicket(
      station.printerIp,
      station.printerPort,
      buildAmendTicket({
        stationName: station.name,
        orderNumber: order.orderNumber,
        tableLabel: table?.name,
        itemName: after.nameSnapshot,
        wasQuantity: before.quantity,
        nowQuantity: after.quantity,
        details: [
          ...after.extras.map((e) => `+ ${e.nameSnapshot}`),
          ...after.comboSlots.flatMap((s) =>
            s.options.map((o) => `${s.nameSnapshot}: ${o.nameSnapshot}`),
          ),
        ],
        note: after.note,
      }),
    );
    if (!result.success) {
      this.logger.error(
        `Change to "${after.nameSnapshot}" did not reach ${station.name}: ${result.error}`,
      );
    }
  }

  /// The station that items with no station of their own fall back to. A
  /// kitchen with a single active station has one obvious destination — send
  /// everything there, which is what most cafes have and expect. With none or
  /// several active stations there is nothing to guess, so those items stay
  /// unrouted rather than print somewhere arbitrary.
  private async soleActiveStationId(branchId: string): Promise<string | null> {
    const active = await this.prisma.kitchenStation.findMany({
      where: { branchId, isActive: true },
      select: { id: true },
      take: 2,
    });
    return active.length === 1 ? active[0].id : null;
  }

  async printTicketsFor(
    order: { id: string; orderNumber: number; tableId: string | null; branchId: string },
    items: TicketItem[],
  ): Promise<string[]> {
    if (items.length === 0) return [];

    // Resolve each item's destination, letting an unassigned item fall back to
    // the sole active station. Computed, not written back — the fallback is a
    // routing decision for this print, not a change to the order.
    const fallbackStationId = items.some((i) => !i.kitchenStationId)
      ? await this.soleActiveStationId(order.branchId)
      : null;
    const stationOf = (i: TicketItem) => i.kitchenStationId ?? fallbackStationId;

    const unrouted = items.filter((i) => !stationOf(i));
    const routed = items.filter((i) => stationOf(i));
    if (unrouted.length > 0) {
      this.logger.log(
        `Order #${order.orderNumber}: ${unrouted.length} item(s) route to no station — nothing to print`,
      );
    }
    const printedIds = unrouted.map((i) => i.id);
    if (routed.length === 0) return printedIds;

    const stationIds = [...new Set(routed.map((i) => stationOf(i)!))];
    const stations = await this.prisma.kitchenStation.findMany({
      where: { id: { in: stationIds } },
    });
    const table = order.tableId
      ? await this.prisma.diningTable.findUnique({ where: { id: order.tableId } })
      : null;

    for (const station of stations) {
      const stationItems = routed.filter((i) => stationOf(i) === station.id);

      if (!station.printerIp) {
        // Counted as printed on purpose. A station with no printer means there
        // is nowhere for this ticket to go, and holding the order back would
        // put a cafe that has not wired a printer yet into a retry loop that
        // alarms the cashier for ever. The misconfiguration belongs on the
        // printers screen, which flags a station that has dishes but no
        // address — not in the middle of service.
        this.logger.warn(
          `Station "${station.name}" has no printerIp — ${stationItems.length} item(s) not printed`,
        );
        printedIds.push(...stationItems.map((i) => i.id));
        continue;
      }

      const ticket = buildTicket({
        stationName: station.name,
        orderNumber: order.orderNumber,
        tableLabel: table?.name,
        items: stationItems.map((i) => ({
          name: i.nameSnapshot,
          quantity: i.quantity,
          note: i.note,
          details: [
            ...i.extras.map((e) => `+ ${e.nameSnapshot}`),
            ...i.comboSlots.flatMap((s) =>
              s.options.map((o) => `${s.nameSnapshot}: ${o.nameSnapshot}`),
            ),
          ],
        })),
      });

      const result = await sendTicket(station.printerIp, station.printerPort, ticket);
      if (result.success) {
        this.logger.log(
          `Printed ${stationItems.length} item(s) of order #${order.orderNumber} to "${station.name}"`,
        );
        printedIds.push(...stationItems.map((i) => i.id));
      } else {
        this.logger.warn(
          `Order #${order.orderNumber} to "${station.name}" failed: ${result.error}`,
        );
      }
    }

    return printedIds;
  }

  async printOrderTickets(order: OrderWithItems): Promise<void> {
    const fallbackStationId = order.items.some((i) => !i.kitchenStationId)
      ? await this.soleActiveStationId(order.branchId)
      : null;
    const stationOf = (i: { kitchenStationId: string | null }) => i.kitchenStationId ?? fallbackStationId;

    const stationIds = [...new Set(order.items.map(stationOf).filter(Boolean))] as string[];
    if (stationIds.length === 0) {
      this.logger.warn(`Order #${order.orderNumber} has no station-routed items — nothing to print`);
      return;
    }

    const stations = await this.prisma.kitchenStation.findMany({ where: { id: { in: stationIds } } });
    const table = order.tableId
      ? await this.prisma.diningTable.findUnique({ where: { id: order.tableId } })
      : null;

    for (const station of stations) {
      const items = order.items.filter((i) => stationOf(i) === station.id);
      const ticket = buildTicket({
        stationName: station.name,
        orderNumber: order.orderNumber,
        tableLabel: table?.name,
        items: items.map((i) => ({
          name: i.nameSnapshot,
          quantity: i.quantity,
          note: i.note,
          details: [
            ...i.extras.map((e) => `+ ${e.nameSnapshot}`),
            ...i.comboSlots.flatMap((s) => s.options.map((o) => `${s.nameSnapshot}: ${o.nameSnapshot}`)),
          ],
        })),
      });

      if (!station.printerIp) {
        this.logger.warn(`Station "${station.name}" has no printerIp configured — skipping print`);
        continue;
      }
      const result = await sendTicket(station.printerIp, station.printerPort, ticket);
      if (result.success) {
        this.logger.log(`Printed order #${order.orderNumber} to "${station.name}"`);
      } else {
        this.logger.warn(`Failed to print order #${order.orderNumber} to "${station.name}": ${result.error}`);
      }
    }
  }
}

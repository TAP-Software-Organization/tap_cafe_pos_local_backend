import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../common/prisma/prisma.service';
import { RequestContext } from '../../common/types/request-context';
import { CreateStationDto } from './dto/create-station.dto';
import { UpdateStationDto } from './dto/update-station.dto';
import { KitchenOrderQueryDto } from './dto/kitchen-order-query.dto';
import { buildTicket, sendTicket } from './escpos-printer';

type OrderWithItems = {
  id: string;
  orderNumber: number;
  tableId: string | null;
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

@Injectable()
export class KitchenService {
  private readonly logger = new Logger(KitchenService.name);

  constructor(private readonly prisma: PrismaService) {}

  // ---------------------------------------------------------------------
  // Stations
  // ---------------------------------------------------------------------

  listStations(ctx: RequestContext) {
    return this.prisma.kitchenStation.findMany({ where: { branchId: ctx.branchId } });
  }

  createStation(ctx: RequestContext, dto: CreateStationDto) {
    return this.prisma.kitchenStation.create({ data: { branchId: ctx.branchId, ...dto } });
  }

  async updateStation(ctx: RequestContext, id: string, dto: UpdateStationDto) {
    await this.findOwnedStation(id, ctx.branchId);
    return this.prisma.kitchenStation.update({ where: { id }, data: dto });
  }

  async deleteStation(ctx: RequestContext, id: string) {
    await this.findOwnedStation(id, ctx.branchId);
    return this.prisma.kitchenStation.delete({ where: { id } });
  }

  private async findOwnedStation(id: string, branchId: string) {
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

  async printOrderTickets(order: OrderWithItems): Promise<void> {
    const stationIds = [...new Set(order.items.map((i) => i.kitchenStationId).filter(Boolean))] as string[];
    if (stationIds.length === 0) {
      this.logger.warn(`Order #${order.orderNumber} has no station-routed items — nothing to print`);
      return;
    }

    const stations = await this.prisma.kitchenStation.findMany({ where: { id: { in: stationIds } } });
    const table = order.tableId
      ? await this.prisma.diningTable.findUnique({ where: { id: order.tableId } })
      : null;

    for (const station of stations) {
      const items = order.items.filter((i) => i.kitchenStationId === station.id);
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

import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service';
import { httpFail } from '../../common/utils/http-fail';
import { RequestContext } from '../../common/types/request-context';
import { KitchenService } from '../kitchen/kitchen.service';
import { RealtimeGateway } from '../realtime/realtime.gateway';
import { CreateOrderDto } from './dto/create-order.dto';
import { AddItemDto } from './dto/add-item.dto';
import { UpdateItemDto } from './dto/update-item.dto';
import { ApplyDiscountDto } from './dto/apply-discount.dto';
import { CancelOrderDto } from './dto/cancel-order.dto';
import { OrderQueryDto } from './dto/order-query.dto';
import { PublicCreateOrderDto } from './dto/public-create-order.dto';

const EDITABLE_STATUSES = ['DRAFT', 'OPEN'];
const DISCOUNTABLE_STATUSES = ['PENDING', 'DRAFT', 'OPEN', 'SENT_TO_KITCHEN', 'COOKING', 'READY'];
const CANCELLABLE_STATUSES = [
  'PENDING',
  'DRAFT',
  'OPEN',
  'SENT_TO_KITCHEN',
  'COOKING',
  'READY',
  'OUT_FOR_DELIVERY',
];

const ORDER_INCLUDE = {
  items: {
    include: { extras: true, comboSlots: { include: { options: true } } },
    orderBy: { sortOrder: 'asc' as const },
  },
} satisfies Prisma.OrderInclude;

@Injectable()
export class OrdersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly kitchen: KitchenService,
    private readonly realtime: RealtimeGateway,
  ) {}

  async listOrders(ctx: RequestContext, query: OrderQueryDto) {
    return this.prisma.order.findMany({
      where: { branchId: ctx.branchId, ...(query.status ? { orderStatus: query.status } : {}) },
      include: ORDER_INCLUDE,
      orderBy: { createdAt: 'desc' },
    });
  }

  async getOrder(ctx: RequestContext, id: string) {
    return this.findOwned(id, ctx.branchId);
  }

  async createOrder(ctx: RequestContext, dto: CreateOrderDto) {
    const shift = await this.prisma.shift.findFirst({
      where: { branchId: ctx.branchId, status: 'OPEN' },
    });
    if (!shift) {
      httpFail(400, 'No open shift — open a shift before creating orders');
    }

    if (dto.orderType === 'DINE_IN') {
      if (!dto.tableId) {
        httpFail(400, 'tableId is required for a DINE_IN order');
      }
      const table = await this.prisma.diningTable.findUnique({
        where: { id: dto.tableId },
        include: { hall: true },
      });
      if (!table || table.hall.branchId !== ctx.branchId) {
        httpFail(400, 'tableId does not belong to this branch');
      }
    }

    const orderNumber = (await this.prisma.order.count({ where: { shiftId: shift!.id } })) + 1;

    return this.prisma.order.create({
      data: {
        tenantId: ctx.tenantId,
        branchId: ctx.branchId,
        shiftId: shift!.id,
        tableId: dto.orderType === 'DINE_IN' ? dto.tableId : undefined,
        orderNumber,
        orderType: dto.orderType,
        guestsCount: dto.guestsCount,
        customerName: dto.customerName,
        customerPhone: dto.customerPhone,
        note: dto.note,
        createdBy: ctx.userId,
      },
      include: ORDER_INCLUDE,
    });
  }

  async addItem(ctx: RequestContext, orderId: string, dto: AddItemDto) {
    const order = await this.findOwned(orderId, ctx.branchId);
    this.requireStatus(order, EDITABLE_STATUSES, 'Order is not open for editing');

    const quantity = dto.quantity ?? 1;
    if (dto.itemType === 'DISH') {
      await this.addDishItem(ctx.branchId, order.id, dto, quantity);
    } else {
      await this.addComboItem(ctx.branchId, order.id, dto, quantity);
    }

    if (order.orderStatus === 'DRAFT') {
      await this.prisma.order.update({ where: { id: order.id }, data: { orderStatus: 'OPEN' } });
    }
    await this.recomputeTotals(order.id);
    return this.findOwned(order.id, ctx.branchId);
  }

  async updateItem(ctx: RequestContext, orderId: string, itemId: string, dto: UpdateItemDto) {
    const order = await this.findOwned(orderId, ctx.branchId);
    this.requireStatus(order, EDITABLE_STATUSES, 'Order is not open for editing');

    const item = order.items.find((i) => i.id === itemId);
    if (!item) throw new NotFoundException('Order item not found');

    const quantity = dto.quantity ?? item.quantity;
    await this.prisma.orderItem.update({
      where: { id: itemId },
      data: {
        quantity,
        note: dto.note ?? item.note,
        totalPrice: Number(item.unitPrice) * quantity,
      },
    });

    await this.recomputeTotals(order.id);
    return this.findOwned(order.id, ctx.branchId);
  }

  async removeItem(ctx: RequestContext, orderId: string, itemId: string) {
    const order = await this.findOwned(orderId, ctx.branchId);
    this.requireStatus(order, EDITABLE_STATUSES, 'Order is not open for editing');

    const item = order.items.find((i) => i.id === itemId);
    if (!item) throw new NotFoundException('Order item not found');

    await this.prisma.orderItem.delete({ where: { id: itemId } });
    await this.recomputeTotals(order.id);
    return this.findOwned(order.id, ctx.branchId);
  }

  async applyDiscount(ctx: RequestContext, orderId: string, dto: ApplyDiscountDto) {
    const order = await this.findOwned(orderId, ctx.branchId);
    this.requireStatus(order, DISCOUNTABLE_STATUSES, 'Order can no longer be discounted');

    await this.prisma.order.update({
      where: { id: order.id },
      data: { discountType: dto.discountType, discountValue: dto.discountValue },
    });
    await this.recomputeTotals(order.id);
    return this.findOwned(order.id, ctx.branchId);
  }

  async sendToKitchen(ctx: RequestContext, orderId: string) {
    const order = await this.findOwned(orderId, ctx.branchId);
    this.requireStatus(order, ['OPEN'], 'Order must be OPEN (with at least one item) to send to kitchen');
    if (order.items.length === 0) {
      httpFail(400, 'Cannot send an empty order to the kitchen');
    }

    const updated = await this.prisma.order.update({
      where: { id: order.id },
      data: { orderStatus: 'SENT_TO_KITCHEN', sentAt: new Date() },
      include: ORDER_INCLUDE,
    });

    // Fire-and-forget — a printer being offline should never block the
    // order transition the waiter/cashier is waiting on.
    this.kitchen.printOrderTickets(updated).catch(() => undefined);

    return updated;
  }

  async cancelOrder(ctx: RequestContext, orderId: string, dto: CancelOrderDto) {
    const order = await this.findOwned(orderId, ctx.branchId);
    this.requireStatus(order, CANCELLABLE_STATUSES, 'Order can no longer be cancelled');

    return this.prisma.order.update({
      where: { id: order.id },
      data: {
        orderStatus: 'CANCELLED',
        cancelledReason: dto.reason,
        cancelledBy: ctx.userId,
        cancelledAt: new Date(),
      },
      include: ORDER_INCLUDE,
    });
  }

  async acceptOrder(ctx: RequestContext, orderId: string) {
    const order = await this.findOwned(orderId, ctx.branchId);
    this.requireStatus(order, ['PENDING'], 'Only a PENDING order can be accepted');

    return this.prisma.order.update({
      where: { id: order.id },
      data: { orderStatus: 'OPEN', servedBy: ctx.userId },
      include: ORDER_INCLUDE,
    });
  }

  // ---------------------------------------------------------------------
  // Public (tablet) order creation — no caller identity. branchId and
  // tenantId are derived from tableId's own hall, never accepted from the
  // client, same rule as public-tables.controller.ts's call-waiter route.
  // Lands as PENDING with createdBy left null (see schema comment) until a
  // waiter in the authenticated app calls acceptOrder above.
  // ---------------------------------------------------------------------

  async createPublicOrder(dto: PublicCreateOrderDto) {
    const table = await this.prisma.diningTable.findUnique({
      where: { id: dto.tableId },
      include: { hall: true },
    });
    if (!table) throw new NotFoundException('Table not found');
    const branchId = table.hall.branchId;
    const branch = await this.prisma.branch.findUniqueOrThrow({ where: { id: branchId } });

    const shift = await this.prisma.shift.findFirst({ where: { branchId, status: 'OPEN' } });
    if (!shift) {
      httpFail(400, 'This branch has no open shift right now — flag down a staff member');
    }

    const orderNumber = (await this.prisma.order.count({ where: { shiftId: shift!.id } })) + 1;

    const order = await this.prisma.order.create({
      data: {
        tenantId: branch.tenantId,
        branchId,
        shiftId: shift!.id,
        tableId: table.id,
        orderNumber,
        orderType: 'DINE_IN',
        orderStatus: 'PENDING',
        customerName: dto.customerName,
        customerPhone: dto.customerPhone,
        note: dto.note,
        createdBy: null,
      },
    });

    for (const item of dto.items) {
      const quantity = item.quantity ?? 1;
      if (item.itemType === 'DISH') {
        await this.addDishItem(branchId, order.id, item, quantity);
      } else {
        await this.addComboItem(branchId, order.id, item, quantity);
      }
    }

    await this.recomputeTotals(order.id);
    const created = await this.findOwned(order.id, branchId);

    const assignedWaiterIds = (
      await this.prisma.waiterTableAssignment.findMany({ where: { tableId: table.id } })
    ).map((a) => a.waiterId);
    this.realtime.notifyWaiters(assignedWaiterIds, { type: 'NEW_ORDER_PENDING', order: created });

    return created;
  }

  // ---------------------------------------------------------------------
  // Item builders
  // ---------------------------------------------------------------------

  private async addDishItem(branchId: string, orderId: string, dto: AddItemDto, quantity: number) {
    if (!dto.dishId) httpFail(400, 'dishId is required for a DISH item');
    const dish = await this.prisma.dish.findUnique({ where: { id: dto.dishId } });
    if (!dish || dish.branchId !== branchId || dish.deletedAt) {
      httpFail(400, 'dishId does not belong to this branch');
    }
    if (dish!.isStoplisted) httpFail(400, `${dish!.nameEn} is currently stoplisted`);

    let extras: { id: string; nameEn: string; priceDelta: Prisma.Decimal }[] = [];
    if (dto.extraIds?.length) {
      const offered = await this.prisma.dishExtra.findMany({
        where: { dishId: dish!.id, extraId: { in: dto.extraIds } },
        include: { extra: true },
      });
      if (offered.length !== new Set(dto.extraIds).size) {
        httpFail(400, 'One or more extras are not offered on this dish');
      }
      extras = offered.map((o) => o.extra);
    }

    const extrasTotal = extras.reduce((sum, e) => sum + Number(e.priceDelta), 0);
    const unitPrice = Number(dish!.price) + extrasTotal;

    await this.prisma.orderItem.create({
      data: {
        orderId,
        itemType: 'DISH',
        dishId: dish!.id,
        kitchenStationId: dish!.kitchenStationId,
        nameSnapshot: dish!.nameEn,
        priceSnapshot: dish!.price,
        imageIdSnapshot: dish!.imageId,
        quantity,
        unitPrice,
        totalPrice: unitPrice * quantity,
        note: dto.note,
        extras: {
          create: extras.map((e) => ({
            extraId: e.id,
            nameSnapshot: e.nameEn,
            priceDelta: e.priceDelta,
          })),
        },
      },
    });
  }

  private async addComboItem(branchId: string, orderId: string, dto: AddItemDto, quantity: number) {
    if (!dto.comboId) httpFail(400, 'comboId is required for a COMBO item');
    const combo = await this.prisma.combo.findUnique({
      where: { id: dto.comboId },
      include: { slots: { include: { options: { include: { dish: true } } } } },
    });
    if (!combo || combo.branchId !== branchId || combo.deletedAt) {
      httpFail(400, 'comboId does not belong to this branch');
    }

    const selectionsBySlot = new Map((dto.comboSlotSelections ?? []).map((s) => [s.comboSlotId, s]));
    let optionsTotal = 0;
    const slotBuilds: {
      comboSlotId: string;
      nameSnapshot: string;
      options: { dishId: string; nameSnapshot: string; priceDelta: Prisma.Decimal; pick: number }[];
    }[] = [];

    for (const slot of combo!.slots) {
      const selection = selectionsBySlot.get(slot.id);
      if (!selection) {
        if (slot.isRequired) httpFail(400, `Slot "${slot.nameEn}" is required`);
        continue;
      }
      if (selection.dishIds.length !== slot.quantity) {
        httpFail(400, `Slot "${slot.nameEn}" needs exactly ${slot.quantity} pick(s)`);
      }

      const options = selection.dishIds.map((dishId, index) => {
        const option = slot.options.find((o) => o.dishId === dishId);
        if (!option) httpFail(400, `Dish is not a valid option for slot "${slot.nameEn}"`);
        optionsTotal += Number(option!.priceDelta);
        return {
          dishId,
          nameSnapshot: option!.dish.nameEn,
          priceDelta: option!.priceDelta,
          pick: index + 1,
        };
      });

      slotBuilds.push({ comboSlotId: slot.id, nameSnapshot: slot.nameEn, options });
    }

    const unitPrice = Number(combo!.basePrice) + optionsTotal;

    await this.prisma.orderItem.create({
      data: {
        orderId,
        itemType: 'COMBO',
        comboId: combo!.id,
        nameSnapshot: combo!.nameEn,
        priceSnapshot: combo!.basePrice,
        imageIdSnapshot: combo!.imageId,
        quantity,
        unitPrice,
        totalPrice: unitPrice * quantity,
        note: dto.note,
        comboSlots: {
          create: slotBuilds.map((s) => ({
            comboSlotId: s.comboSlotId,
            nameSnapshot: s.nameSnapshot,
            options: { create: s.options },
          })),
        },
      },
    });
  }

  // ---------------------------------------------------------------------
  // Totals
  // ---------------------------------------------------------------------

  private async recomputeTotals(orderId: string) {
    const order = await this.prisma.order.findUniqueOrThrow({
      where: { id: orderId },
      include: { items: true },
    });
    const branch = await this.prisma.branch.findUniqueOrThrow({ where: { id: order.branchId } });

    const subtotal = order.items.reduce((sum, i) => sum + Number(i.totalPrice), 0);

    let discountTotal = 0;
    if (order.discountType && order.discountValue) {
      discountTotal =
        order.discountType === 'PERCENT'
          ? subtotal * (Number(order.discountValue) / 100)
          : Number(order.discountValue);
      discountTotal = Math.min(discountTotal, subtotal);
    }

    const taxPercent = order.taxPercent ?? branch.serviceTaxPercent ?? 0;
    const taxTotal = (subtotal - discountTotal) * (taxPercent / 100);
    const total = subtotal - discountTotal + taxTotal;

    await this.prisma.order.update({
      where: { id: orderId },
      data: { subtotal, discountTotal, taxTotal, total, updatedAt: new Date() },
    });
  }

  // ---------------------------------------------------------------------
  // Shared helpers
  // ---------------------------------------------------------------------

  private async findOwned(id: string, branchId: string) {
    const order = await this.prisma.order.findUnique({ where: { id }, include: ORDER_INCLUDE });
    if (!order || order.branchId !== branchId) {
      throw new NotFoundException('Order not found');
    }
    return order;
  }

  private requireStatus(
    order: { orderStatus: string },
    allowed: string[],
    message: string,
  ): void {
    if (!allowed.includes(order.orderStatus)) {
      httpFail(400, message);
    }
  }
}

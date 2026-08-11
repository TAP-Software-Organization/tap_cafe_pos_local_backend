import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service';
import { httpFail } from '../../common/utils/http-fail';
import { money, round2, sumMoney, ZERO } from '../../common/utils/money';
import {
  computeAppliedPromotions,
  EnginePromotion,
  PromoLine,
} from '../promotions/promotion-engine';
import { RequestContext } from '../../common/types/request-context';
import { KitchenService } from '../kitchen/kitchen.service';
import { RealtimeGateway } from '../realtime/realtime.gateway';
import { CreateOrderDto } from './dto/create-order.dto';
import { AddItemDto } from './dto/add-item.dto';
import { UpdateItemDto } from './dto/update-item.dto';
import { CancelOrderDto } from './dto/cancel-order.dto';
import { OrderQueryDto } from './dto/order-query.dto';
import { PendingOrderQueryDto } from './dto/pending-order-query.dto';
import { PublicCreateOrderDto } from './dto/public-create-order.dto';

const EDITABLE_STATUSES = ['PENDING', 'DRAFT', 'OPEN'];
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
    include: {
      extras: true,
      comboSlots: {
        include: {
          options: { include: { extras: true } },
        },
      },
    },
    orderBy: { sortOrder: 'asc' as const },
  },
  orderPromotions: true,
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

  async listPendingOrders(ctx: RequestContext, query: PendingOrderQueryDto = {}) {
    const where: Prisma.OrderWhereInput = {
      branchId: ctx.branchId,
      orderStatus: 'PENDING',
    };

    if (query.tableId) {
      const table = await this.prisma.diningTable.findUnique({
        where: { id: query.tableId },
        include: { hall: true },
      });
      if (!table || table.hall.branchId !== ctx.branchId) {
        httpFail(400, 'tableId does not belong to this branch');
      }

      if (await this.isWaiterRole(ctx.roleId)) {
        const assignment = await this.prisma.waiterTableAssignment.findUnique({
          where: { tableId_waiterId: { tableId: query.tableId, waiterId: ctx.userId } },
        });
        if (!assignment) {
          httpFail(403, 'You are not assigned to this table');
        }
      }

      where.tableId = query.tableId;
    } else if (await this.isWaiterRole(ctx.roleId)) {
      const assignments = await this.prisma.waiterTableAssignment.findMany({
        where: { waiterId: ctx.userId },
        select: { tableId: true },
      });
      where.tableId = { in: assignments.map((a) => a.tableId) };
    }

    return this.prisma.order.findMany({
      where,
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
    await this.assertCanEditOrder(ctx, order);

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
    await this.assertCanEditOrder(ctx, order);

    const item = order.items.find((i) => i.id === itemId);
    if (!item) throw new NotFoundException('Order item not found');

    if (dto.extraIds !== undefined && item.itemType !== 'DISH') {
      httpFail(400, 'extraIds can only be set on DISH items');
    }
    if (dto.comboSlotSelections !== undefined && item.itemType !== 'COMBO') {
      httpFail(400, 'comboSlotSelections can only be set on COMBO items');
    }

    const quantity = dto.quantity ?? item.quantity;
    let unitPrice = money(item.unitPrice);

    if (item.itemType === 'DISH' && dto.extraIds !== undefined) {
      if (!item.dishId) httpFail(400, 'DISH item is missing dishId');
      const extras = await this.resolveDishExtras(item.dishId, dto.extraIds);
      const extrasTotal = sumMoney(extras.map((e) => e.priceDelta));
      unitPrice = round2(money(item.priceSnapshot).add(extrasTotal));

      await this.prisma.$transaction(async (tx) => {
        await tx.orderItemExtra.deleteMany({ where: { orderItemId: itemId } });
        if (extras.length) {
          await tx.orderItemExtra.createMany({
            data: extras.map((e) => ({
              orderItemId: itemId,
              extraId: e.id,
              nameSnapshot: e.nameEn,
              priceDelta: e.priceDelta,
            })),
          });
        }
        await tx.orderItem.update({
          where: { id: itemId },
          data: {
            quantity,
            note: dto.note ?? item.note,
            unitPrice,
            totalPrice: round2(unitPrice.mul(quantity)),
          },
        });
      });
    } else if (item.itemType === 'COMBO' && dto.comboSlotSelections !== undefined) {
      if (!item.comboId) httpFail(400, 'COMBO item is missing comboId');
      const { slotBuilds, unitPrice: comboUnitPrice, basePrice } = await this.buildComboSlots(
        ctx.branchId,
        item.comboId,
        dto.comboSlotSelections,
      );
      unitPrice = comboUnitPrice;

      await this.prisma.$transaction(async (tx) => {
        await tx.orderItemComboSlot.deleteMany({ where: { orderItemId: itemId } });
        await tx.orderItem.update({
          where: { id: itemId },
          data: {
            quantity,
            note: dto.note ?? item.note,
            priceSnapshot: basePrice,
            unitPrice,
            totalPrice: round2(unitPrice.mul(quantity)),
            comboSlots: {
              create: slotBuilds.map((s) => ({
                comboSlotId: s.comboSlotId,
                nameSnapshot: s.nameSnapshot,
                options: {
                  create: s.options.map((o) => ({
                    dishId: o.dishId,
                    nameSnapshot: o.nameSnapshot,
                    priceDelta: o.priceDelta,
                    pick: o.pick,
                    extras: { create: o.extras },
                  })),
                },
              })),
            },
          },
        });
      });
    } else {
      await this.prisma.orderItem.update({
        where: { id: itemId },
        data: {
          quantity,
          note: dto.note ?? item.note,
          totalPrice: round2(unitPrice.mul(quantity)),
        },
      });
    }

    await this.recomputeTotals(order.id);
    return this.findOwned(order.id, ctx.branchId);
  }

  async removeItem(ctx: RequestContext, orderId: string, itemId: string) {
    const order = await this.findOwned(orderId, ctx.branchId);
    this.requireStatus(order, EDITABLE_STATUSES, 'Order is not open for editing');
    await this.assertCanEditOrder(ctx, order);

    const item = order.items.find((i) => i.id === itemId);
    if (!item) throw new NotFoundException('Order item not found');

    await this.prisma.orderItem.delete({ where: { id: itemId } });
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

    return this.prisma.$transaction(async (tx) => {
      // Releasing the promotions this order held frees their global max_uses
      // budget — a cancelled order never consumed the promotion.
      await tx.orderPromotion.deleteMany({ where: { orderId: order.id } });
      return tx.order.update({
        where: { id: order.id },
        data: {
          orderStatus: 'CANCELLED',
          cancelledReason: dto.reason,
          cancelledBy: ctx.userId,
          cancelledAt: new Date(),
        },
        include: ORDER_INCLUDE,
      });
    });
  }

  async acceptOrder(ctx: RequestContext, orderId: string) {
    const order = await this.findOwned(orderId, ctx.branchId);
    this.requireStatus(order, ['PENDING'], 'Only a PENDING order can be accepted');
    await this.assertWaiterAssignedToOrderTable(ctx, order.tableId);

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

    const recipientIds = [...new Set([...assignedWaiterIds, ...deskStaffIds])];
    this.realtime.notifyUsers(recipientIds, { type: 'NEW_ORDER_PENDING', order: created });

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
    if (dish!.isActive === false) httpFail(400, `${dish!.nameEn} is currently inactive`);
    if (dish!.deletedAt) httpFail(400, `${dish!.nameEn} is not available`);

    const extras = await this.resolveDishExtras(dish!.id, dto.extraIds ?? []);
    const extrasTotal = sumMoney(extras.map((e) => e.priceDelta));
    const unitPrice = round2(money(dish!.price).add(extrasTotal));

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
        totalPrice: round2(unitPrice.mul(quantity)),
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
    const { slotBuilds, unitPrice, basePrice, nameEn, imageId } = await this.buildComboSlots(
      branchId,
      dto.comboId,
      dto.comboSlotSelections ?? [],
    );

    await this.prisma.orderItem.create({
      data: {
        orderId,
        itemType: 'COMBO',
        comboId: dto.comboId,
        nameSnapshot: nameEn,
        priceSnapshot: basePrice,
        imageIdSnapshot: imageId,
        quantity,
        unitPrice,
        totalPrice: round2(unitPrice.mul(quantity)),
        note: dto.note,
        comboSlots: {
          create: slotBuilds.map((s) => ({
            comboSlotId: s.comboSlotId,
            nameSnapshot: s.nameSnapshot,
            options: {
              create: s.options.map((o) => ({
                dishId: o.dishId,
                nameSnapshot: o.nameSnapshot,
                priceDelta: o.priceDelta,
                pick: o.pick,
                extras: { create: o.extras },
              })),
            },
          })),
        },
      },
    });
  }

  private async resolveDishExtras(dishId: string, extraIds: string[]) {
    if (!extraIds.length) return [] as { id: string; nameEn: string; priceDelta: Prisma.Decimal }[];
    const offered = await this.prisma.dishExtra.findMany({
      where: { dishId, extraId: { in: extraIds } },
      include: { extra: true },
    });
    if (offered.length !== new Set(extraIds).size) {
      httpFail(400, 'One or more extras are not offered on this dish');
    }
    return offered.map((o) => o.extra);
  }

  private async buildComboSlots(
    branchId: string,
    comboId: string,
    selections: {
      comboSlotId: string;
      picks?: { dishId: string; extraIds?: string[] }[];
      dishIds?: string[];
    }[],
  ) {
    const combo = await this.prisma.combo.findUnique({
      where: { id: comboId },
      include: { slots: { include: { options: { include: { dish: true } } } } },
    });
    if (!combo || combo.branchId !== branchId || combo.deletedAt) {
      httpFail(400, 'comboId does not belong to this branch');
    }
    if (combo!.isActive === false) {
      httpFail(400, `${combo!.nameEn} is currently inactive`);
    }

    const selectionsBySlot = new Map(selections.map((s) => [s.comboSlotId, s]));
    let optionsTotal = ZERO;
    const slotBuilds: {
      comboSlotId: string;
      nameSnapshot: string;
      options: {
        dishId: string;
        nameSnapshot: string;
        priceDelta: Prisma.Decimal;
        pick: number;
        extras: { extraId: string; nameSnapshot: string; priceDelta: Prisma.Decimal }[];
      }[];
    }[] = [];

    for (const slot of combo!.slots) {
      const selection = selectionsBySlot.get(slot.id);
      if (!selection) {
        if (slot.isRequired) httpFail(400, `Slot "${slot.nameEn}" is required`);
        continue;
      }

      const picks =
        selection.picks?.map((p) => ({ dishId: p.dishId, extraIds: p.extraIds ?? [] })) ??
        selection.dishIds?.map((dishId) => ({ dishId, extraIds: [] as string[] }));

      if (!picks?.length) {
        httpFail(400, `Slot "${slot.nameEn}" needs picks or dishIds`);
      }
      if (picks!.length !== slot.quantity) {
        httpFail(400, `Slot "${slot.nameEn}" needs exactly ${slot.quantity} pick(s)`);
      }

      const options: {
        dishId: string;
        nameSnapshot: string;
        priceDelta: Prisma.Decimal;
        pick: number;
        extras: { extraId: string; nameSnapshot: string; priceDelta: Prisma.Decimal }[];
      }[] = [];

      for (let index = 0; index < picks!.length; index++) {
        const pick = picks![index];
        const option = slot.options.find((o) => o.dishId === pick.dishId);
        if (!option) httpFail(400, `Dish is not a valid option for slot "${slot.nameEn}"`);
        if (option!.dish.isActive === false) {
          httpFail(400, `${option!.dish.nameEn} is currently inactive`);
        }
        if (option!.dish.deletedAt) {
          httpFail(400, `${option!.dish.nameEn} is not available`);
        }

        let extras: { extraId: string; nameSnapshot: string; priceDelta: Prisma.Decimal }[] = [];
        if (pick.extraIds.length) {
          const offered = await this.resolveDishExtras(pick.dishId, pick.extraIds);
          extras = offered.map((e) => ({
            extraId: e.id,
            nameSnapshot: e.nameEn,
            priceDelta: e.priceDelta,
          }));
        }

        const extrasTotal = sumMoney(extras.map((e) => e.priceDelta));
        optionsTotal = optionsTotal.add(option!.priceDelta).add(extrasTotal);

        options.push({
          dishId: pick.dishId,
          nameSnapshot: option!.dish.nameEn,
          priceDelta: option!.priceDelta,
          pick: index + 1,
          extras,
        });
      }

      slotBuilds.push({ comboSlotId: slot.id, nameSnapshot: slot.nameEn, options });
    }

    return {
      slotBuilds,
      unitPrice: round2(money(combo!.basePrice).add(optionsTotal)),
      basePrice: combo!.basePrice,
      nameEn: combo!.nameEn,
      imageId: combo!.imageId,
    };
  }

  // ---------------------------------------------------------------------
  // Totals
  // ---------------------------------------------------------------------

  /// Recomputes an order's money: item subtotal, auto-applied promotions
  /// (rewritten into the order_promotions ledger each time), tax, and total.
  /// The whole pass runs in one Serializable transaction so the global
  /// max_uses gate can't be raced past by two orders claiming the last use.
  private async recomputeTotals(orderId: string) {
    await this.prisma.$transaction(
      async (tx) => {
        const order = await tx.order.findUniqueOrThrow({
          where: { id: orderId },
          include: { items: true },
        });
        const branch = await tx.branch.findUniqueOrThrow({ where: { id: order.branchId } });

        const subtotal = round2(sumMoney(order.items.map((i) => i.totalPrice)));

        // Category membership for each line — promotions target dishes,
        // combos, or the categories they belong to.
        const dishIds = order.items.filter((i) => i.dishId).map((i) => i.dishId!);
        const comboIds = order.items.filter((i) => i.comboId).map((i) => i.comboId!);
        const [dishCats, comboCats] = await Promise.all([
          dishIds.length
            ? tx.dishCategory.findMany({ where: { dishId: { in: dishIds } } })
            : Promise.resolve([]),
          comboIds.length
            ? tx.comboCategory.findMany({ where: { comboId: { in: comboIds } } })
            : Promise.resolve([]),
        ]);
        const dishCatMap = new Map<string, Set<string>>();
        for (const dc of dishCats) {
          (dishCatMap.get(dc.dishId) ?? dishCatMap.set(dc.dishId, new Set()).get(dc.dishId)!).add(
            dc.categoryId,
          );
        }
        const comboCatMap = new Map<string, Set<string>>();
        for (const cc of comboCats) {
          (
            comboCatMap.get(cc.comboId) ?? comboCatMap.set(cc.comboId, new Set()).get(cc.comboId)!
          ).add(cc.categoryId);
        }

        const lines: PromoLine[] = order.items.map((i) => ({
          itemId: i.id,
          itemType: i.itemType,
          dishId: i.dishId,
          comboId: i.comboId,
          categoryIds:
            (i.itemType === 'DISH'
              ? dishCatMap.get(i.dishId ?? '')
              : comboCatMap.get(i.comboId ?? '')) ?? new Set<string>(),
          unitPrice: i.unitPrice,
          quantity: i.quantity,
        }));

        const promotions = await tx.promotion.findMany({
          where: { branchId: order.branchId, isActive: true },
          include: { targets: true },
        });
        const enginePromotions: EnginePromotion[] = promotions.map((p) => ({
          id: p.id,
          nameEn: p.nameEn,
          type: p.type,
          scope: p.scope,
          percent: p.percent,
          amount: p.amount,
          maxDiscountAmount: p.maxDiscountAmount,
          maxRewardSets: p.maxRewardSets,
          startsAt: p.startsAt,
          endsAt: p.endsAt,
          daysOfWeek: p.daysOfWeek,
          timeFromMinutes: p.timeFromMinutes,
          timeToMinutes: p.timeToMinutes,
          minOrderAmount: p.minOrderAmount,
          maxUses: p.maxUses,
          priority: p.priority,
          isExclusive: p.isExclusive,
          targets: p.targets.map((t) => ({
            role: t.role,
            dishId: t.dishId,
            categoryId: t.categoryId,
            comboId: t.comboId,
            quantity: t.quantity,
            discountPercent: t.discountPercent,
          })),
        }));

        // Uses already recorded on OTHER orders — the global max_uses gate.
        const usageRows = await tx.orderPromotion.groupBy({
          by: ['promotionId'],
          where: { orderId: { not: orderId }, promotionId: { not: null } },
          _count: { _all: true },
        });
        const usageByPromotion = new Map<string, number>();
        for (const u of usageRows) {
          if (u.promotionId) usageByPromotion.set(u.promotionId, u._count._all);
        }

        const applied = computeAppliedPromotions({
          now: new Date(),
          subtotal,
          lines,
          promotions: enginePromotions,
          usageByPromotion,
        });

        // Rewrite the ledger for this order to match the fresh evaluation.
        await tx.orderPromotion.deleteMany({ where: { orderId } });
        if (applied.length) {
          await tx.orderPromotion.createMany({
            data: applied.map((a) => ({
              orderId,
              promotionId: a.promotionId,
              nameSnapshot: a.nameSnapshot,
              typeSnapshot: a.typeSnapshot,
              discountAmount: a.discountAmount,
            })),
          });
        }

        let discountTotal = round2(sumMoney(applied.map((a) => a.discountAmount)));
        // Cap the total discount: never below zero, and never past the
        // branch's max-discount-per-order guardrail (stops stacked promos
        // gutting a bill).
        const maxPct = branch.maxOrderDiscountPercent ?? 100;
        const discountCap = round2(subtotal.mul(maxPct).div(100));
        if (discountTotal.gt(discountCap)) discountTotal = discountCap;
        if (discountTotal.gt(subtotal)) discountTotal = subtotal;

        const taxPercent = order.taxPercent ?? branch.serviceTaxPercent ?? 0;
        const taxable = subtotal.sub(discountTotal);
        const taxTotal = round2(taxable.mul(taxPercent).div(100));
        const total = round2(subtotal.sub(discountTotal).add(taxTotal));

        await tx.order.update({
          where: { id: orderId },
          data: { subtotal, discountTotal, taxTotal, total, updatedAt: new Date() },
        });
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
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

  private async isWaiterRole(roleId: string): Promise<boolean> {
    const role = await this.prisma.role.findUnique({ where: { id: roleId } });
    return role?.name === 'WAITER';
  }

  /// PENDING edits (and accept) are restricted for waiters to their tables.
  /// DRAFT/OPEN keep the broader orders.create permission check only.
  private async assertCanEditOrder(
    ctx: RequestContext,
    order: { orderStatus: string; tableId: string | null },
  ): Promise<void> {
    if (order.orderStatus !== 'PENDING') return;
    await this.assertWaiterAssignedToOrderTable(ctx, order.tableId);
  }

  /// Waiters may only touch PENDING orders on tables they are assigned to.
  /// Other roles (BRANCH_ADMIN, CASHIER, …) skip this check.
  private async assertWaiterAssignedToOrderTable(
    ctx: RequestContext,
    tableId: string | null,
  ): Promise<void> {
    if (!(await this.isWaiterRole(ctx.roleId))) return;
    if (!tableId) {
      httpFail(403, 'Waiters can only act on orders for an assigned table');
    }
    const assignment = await this.prisma.waiterTableAssignment.findUnique({
      where: { tableId_waiterId: { tableId: tableId!, waiterId: ctx.userId } },
    });
    if (!assignment) {
      httpFail(403, 'You are not assigned to this table');
    }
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

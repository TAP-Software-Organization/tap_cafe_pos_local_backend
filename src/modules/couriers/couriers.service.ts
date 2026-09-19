import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../common/prisma/prisma.service';
import { OrderEventsService } from '../realtime/order-events.service';
import type { RequestContext } from '../../common/types/request-context';

/// Courier assignment on the local POS box.
///
/// Couriers are mobile — they accept/reject/start and stream GPS against the
/// remote (internet-reachable) courier app, and those rows sync back down here.
/// This box's job is the other half: let a cashier attach a specific courier to
/// a delivery order (creating the Delivery row that syncs up and notifies the
/// courier), list the branch's couriers for the picker, and read a delivery's
/// current state for the POS. The order's own status (OUT_FOR_DELIVERY etc.) is
/// set on the remote when the courier acts and arrives here by ordinary order
/// sync; see SyncedOrdersService for the staff notification on delivery changes.
@Injectable()
export class CouriersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly events: OrderEventsService,
  ) {}

  /** The branch's active couriers, for the assignment picker. */
  async list(ctx: RequestContext) {
    const couriers = await this.prisma.courier.findMany({
      where: { branchId: ctx.branchId, isActive: true },
      include: { user: { select: { username: true, phone: true } } },
      orderBy: [{ isOnline: 'desc' }, { isAvailable: 'desc' }],
    });
    return couriers.map((c) => this.courierDto(c));
  }

  /** Attach a courier to a delivery order (directed assignment). Creates or
   *  replaces the Delivery as PENDING_ACCEPTANCE; the row syncs to the remote,
   *  which notifies the courier to accept or reject. Re-calling with a different
   *  courier is how a rejected delivery is reassigned. */
  async assign(ctx: RequestContext, orderId: string, courierId: string) {
    const order = await this.prisma.order.findFirst({
      where: { id: orderId, branchId: ctx.branchId },
      select: { id: true, branchId: true, tableId: true, orderType: true, orderStatus: true },
    });
    if (!order) throw new NotFoundException('Order not found');
    if (order.orderType !== 'DELIVERY') throw new BadRequestException('Not a delivery order');
    if (order.orderStatus === 'CLOSED' || order.orderStatus === 'CANCELLED') {
      throw new BadRequestException('Order is already closed');
    }

    const courier = await this.prisma.courier.findFirst({
      where: { id: courierId, branchId: ctx.branchId, isActive: true },
      include: { user: { select: { username: true, phone: true } } },
    });
    if (!courier) throw new NotFoundException('Courier not found');

    // One delivery per order (deliveries.order_id is unique). A fresh assignment
    // clears any prior accept/pickup/fail bookkeeping.
    await this.prisma.delivery.upsert({
      where: { orderId },
      create: { orderId, courierId, status: 'PENDING_ACCEPTANCE' },
      update: {
        courierId,
        status: 'PENDING_ACCEPTANCE',
        assignedAt: new Date(),
        pickedUpAt: null,
        deliveredAt: null,
        failedAt: null,
        failReason: null,
      },
    });

    await this.announce(order, 'DELIVERY_UPDATED');
    return this.forOrder(ctx, orderId);
  }

  /** Detach the courier — frees the order so another can be assigned. */
  async unassign(ctx: RequestContext, orderId: string) {
    const order = await this.prisma.order.findFirst({
      where: { id: orderId, branchId: ctx.branchId },
      select: { id: true, branchId: true, tableId: true },
    });
    if (!order) throw new NotFoundException('Order not found');
    const existing = await this.prisma.delivery.findUnique({ where: { orderId } });
    if (existing) {
      await this.prisma.delivery.update({
        where: { orderId },
        data: { courierId: null, status: 'REJECTED' },
      });
      await this.announce(order, 'DELIVERY_UPDATED');
    }
    return { ok: true as const };
  }

  /** The delivery + courier for one order, for the POS delivery view. */
  async forOrder(ctx: RequestContext, orderId: string) {
    const order = await this.prisma.order.findFirst({
      where: { id: orderId, branchId: ctx.branchId },
      select: { id: true },
    });
    if (!order) throw new NotFoundException('Order not found');
    const delivery = await this.prisma.delivery.findUnique({
      where: { orderId },
      include: { courier: { include: { user: { select: { username: true, phone: true } } } } },
    });
    if (!delivery) return { orderId, status: null, courier: null };
    return {
      orderId,
      status: delivery.status,
      assignedAt: delivery.assignedAt,
      pickedUpAt: delivery.pickedUpAt,
      deliveredAt: delivery.deliveredAt,
      failedAt: delivery.failedAt,
      courier: delivery.courier ? this.courierDto(delivery.courier) : null,
    };
  }

  private async announce(
    order: { id: string; branchId: string; tableId: string | null },
    type: 'DELIVERY_UPDATED',
  ): Promise<void> {
    // Reuse the order fan-out: a delivery order sits on no table, so this
    // reaches the branch's cashiers + admins (the delivery board).
    await this.events.orderChanged(order, type, await this.forOrderRaw(order.id, order.branchId));
  }

  /** Delivery payload without a branch/ownership re-check (internal). */
  private async forOrderRaw(orderId: string, _branchId: string) {
    const delivery = await this.prisma.delivery.findUnique({
      where: { orderId },
      include: { courier: { include: { user: { select: { username: true, phone: true } } } } },
    });
    return {
      orderId,
      status: delivery?.status ?? null,
      courier: delivery?.courier ? this.courierDto(delivery.courier) : null,
    };
  }

  private courierDto(c: {
    id: string;
    vehicleType: string;
    isActive: boolean;
    isOnline: boolean;
    isAvailable: boolean;
    lat: number | null;
    lng: number | null;
    user: { username: string | null; phone: string };
  }) {
    return {
      id: c.id,
      name: c.user.username ?? c.user.phone,
      phone: c.user.phone,
      vehicle: c.vehicleType,
      isActive: c.isActive,
      isOnline: c.isOnline,
      isAvailable: c.isAvailable,
      lat: c.lat,
      lng: c.lng,
    };
  }
}

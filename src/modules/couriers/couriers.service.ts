import { Injectable } from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { PrismaService } from '../../common/prisma/prisma.service';
import { httpFail } from '../../common/utils/http-fail';
import { RequestContext } from '../../common/types/request-context';
import { OrdersService } from '../orders/orders.service';
import { CreateCourierDto } from './dto/create-courier.dto';
import { UpdateCourierDto } from './dto/update-courier.dto';
import { AssignCourierDto } from './dto/assign-courier.dto';
import { DeliveryStatusDto } from './dto/delivery-status.dto';
import { DeliveryQueryDto } from './dto/delivery-query.dto';

/// A run that has been handed over but has not finished — the courier is out
/// with it, so they are not free and the order is not done.
const IN_FLIGHT = ['ASSIGNED', 'PICKED_UP'] as const;

const COURIER_INCLUDE = {
  user: { select: { id: true, phone: true, username: true, isActive: true } },
} as const;

/// What the list and the picker read off a courier row.
interface CourierRow {
  id: string;
  vehicleType: string;
  isActive: boolean;
  isAvailable: boolean;
  isOnline: boolean;
  lat: number | null;
  lng: number | null;
  user: { id: string; phone: string; username: string | null };
}

interface DeliveryRow {
  id: string;
  orderId: string;
  courierId: string | null;
  status: string;
  assignedAt: Date;
  pickedUpAt: Date | null;
  deliveredAt: Date | null;
  failedAt: Date | null;
  failReason: string | null;
  courier: CourierRow | null;
  order: { tableId: string | null } & Record<string, unknown>;
}

const DELIVERY_INCLUDE = {
  courier: { include: COURIER_INCLUDE },
  order: {
    select: {
      id: true,
      orderNumber: true,
      orderStatus: true,
      branchId: true,
      tableId: true,
      customerName: true,
      customerPhone: true,
      deliveryAddress: true,
      deliveryFee: true,
      total: true,
      createdAt: true,
    },
  },
} as const;

@Injectable()
export class CouriersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly orders: OrdersService,
  ) {}

  // ---------------------------------------------------------------- couriers

  async list(ctx: RequestContext, includeInactive = false) {
    const couriers = await this.prisma.courier.findMany({
      where: {
        branchId: ctx.branchId,
        ...(includeInactive ? {} : { isActive: true }),
      },
      include: COURIER_INCLUDE,
    });

    // One grouped count rather than a query per courier: the picker asks for
    // this list every time it opens.
    const loads = await this.prisma.delivery.groupBy({
      by: ['courierId'],
      where: {
        status: { in: [...IN_FLIGHT] },
        courierId: { in: couriers.map((c) => c.id) },
      },
      _count: { _all: true },
    });
    const load = new Map(loads.map((l) => [l.courierId, l._count._all]));

    return couriers
      .map((courier) => this.asCourier(courier, load.get(courier.id) ?? 0))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  async create(ctx: RequestContext, dto: CreateCourierDto) {
    const phone = dto.phone.trim();
    const username = dto.username?.trim() || null;

    const existing = await this.prisma.user.findUnique({
      where: { phone },
      include: { courier: true },
    });

    if (existing?.courier) {
      httpFail(409, 'This phone is already a courier');
    }
    if (existing && existing.tenantId !== ctx.tenantId) {
      httpFail(409, 'Phone already belongs to an account elsewhere');
    }

    const pinHash = dto.initialPin ? await bcrypt.hash(dto.initialPin, 10) : null;

    const courier = await this.prisma.$transaction(async (tx) => {
      const user = existing
        ? await tx.user.update({
            where: { id: existing.id },
            data: {
              // Only fill a blank — an existing account keeps the name and the
              // PIN it signs in with.
              username: existing.username ?? username,
              pinHash: existing.pinHash ?? pinHash,
            },
          })
        : await tx.user.create({
            data: {
              tenantId: ctx.tenantId,
              phone,
              username,
              pinHash,
              mustChangePin: pinHash !== null,
            },
          });

      return tx.courier.create({
        data: {
          userId: user.id,
          branchId: ctx.branchId,
          vehicleType: dto.vehicleType,
        },
        include: COURIER_INCLUDE,
      });
    });

    return this.asCourier(courier, 0);
  }

  async update(ctx: RequestContext, id: string, dto: UpdateCourierDto) {
    const courier = await this.findOwnedCourier(id, ctx.branchId);

    const username = dto.username?.trim();
    const updated = await this.prisma.$transaction(async (tx) => {
      if (username !== undefined) {
        await tx.user.update({
          where: { id: courier.userId },
          data: { username: username || null },
        });
      }
      return tx.courier.update({
        where: { id: courier.id },
        data: {
          vehicleType: dto.vehicleType,
          isActive: dto.isActive,
          isAvailable: dto.isAvailable,
        },
        include: COURIER_INCLUDE,
      });
    });

    return this.asCourier(updated, await this.inFlightCount(courier.id));
  }

  /// Removes the courier record. The account itself stays — it may be a member
  /// of staff who also drove for a while, and deleting it would take their
  /// order history with it.
  async remove(ctx: RequestContext, id: string) {
    const courier = await this.findOwnedCourier(id, ctx.branchId);

    if ((await this.inFlightCount(courier.id)) > 0) {
      httpFail(409, 'Courier is still out on a delivery');
    }

    await this.prisma.courier.delete({ where: { id: courier.id } });
    return { deleted: true };
  }

  // -------------------------------------------------------------- deliveries

  async listDeliveries(ctx: RequestContext, query: DeliveryQueryDto) {
    const status =
      query.active === 'true'
        ? { in: [...IN_FLIGHT] }
        : query.status
          ? { equals: query.status }
          : undefined;

    const deliveries = await this.prisma.delivery.findMany({
      where: {
        order: { branchId: ctx.branchId },
        ...(status ? { status } : {}),
        ...(query.courierId ? { courierId: query.courierId } : {}),
      },
      include: DELIVERY_INCLUDE,
      orderBy: { assignedAt: 'desc' },
    });

    return deliveries.map((d) => this.asDelivery(d));
  }

  /// Orders that are going out and have nobody carrying them yet — what the
  /// console shows above the courier picker.
  async listUnassigned(ctx: RequestContext) {
    const orders = await this.prisma.order.findMany({
      where: {
        branchId: ctx.branchId,
        orderType: 'DELIVERY',
        orderStatus: { notIn: ['CANCELLED', 'CLOSED', 'DELIVERED'] },
        OR: [{ delivery: null }, { delivery: { courierId: null } }],
      },
      select: DELIVERY_INCLUDE.order.select,
      orderBy: { createdAt: 'asc' },
    });
    return orders;
  }

  async assign(ctx: RequestContext, dto: AssignCourierDto) {
    const order = await this.prisma.order.findFirst({
      where: { id: dto.orderId, branchId: ctx.branchId },
      include: { delivery: true },
    });
    if (!order) httpFail(404, 'Order not found');
    if (order!.orderType !== 'DELIVERY') {
      httpFail(400, 'Only a DELIVERY order can be given to a courier');
    }
    if (['CANCELLED', 'CLOSED'].includes(order!.orderStatus)) {
      httpFail(409, 'Order is no longer open');
    }
    if (order!.delivery?.status === 'DELIVERED') {
      httpFail(409, 'Order has already been delivered');
    }

    const courier = await this.findOwnedCourier(dto.courierId, ctx.branchId);
    if (!courier.isActive) httpFail(409, 'Courier is not active');

    const delivery = await this.prisma.delivery.upsert({
      where: { orderId: order!.id },
      create: {
        orderId: order!.id,
        courierId: courier.id,
        status: 'ASSIGNED',
      },
      // Re-assigning a failed run puts it back in play, so the stamps from the
      // previous attempt have to go with it.
      update: {
        courierId: courier.id,
        status: 'ASSIGNED',
        assignedAt: new Date(),
        pickedUpAt: null,
        failedAt: null,
        failReason: null,
      },
      include: DELIVERY_INCLUDE,
    });

    return this.asDelivery(delivery);
  }

  async setStatus(ctx: RequestContext, id: string, dto: DeliveryStatusDto) {
    const delivery = await this.prisma.delivery.findFirst({
      where: { id, order: { branchId: ctx.branchId } },
      include: DELIVERY_INCLUDE,
    });
    if (!delivery) httpFail(404, 'Delivery not found');
    if (!delivery!.courierId) httpFail(409, 'Delivery has no courier yet');

    const from = delivery!.status;
    const to = dto.status;
    const allowed: Record<string, readonly string[]> = {
      ASSIGNED: ['PICKED_UP', 'FAILED'],
      PICKED_UP: ['DELIVERED', 'FAILED'],
      DELIVERED: [],
      FAILED: [],
    };
    if (!allowed[from].includes(to)) {
      httpFail(409, `A ${from} delivery cannot move to ${to}`);
    }
    if (to === 'FAILED' && !dto.failReason?.trim()) {
      httpFail(400, 'failReason is required when a delivery fails');
    }

    const now = new Date();
    const updated = await this.prisma.$transaction(async (tx) => {
      const row = await tx.delivery.update({
        where: { id: delivery!.id },
        data: {
          status: to,
          pickedUpAt: to === 'PICKED_UP' ? now : undefined,
          deliveredAt: to === 'DELIVERED' ? now : undefined,
          failedAt: to === 'FAILED' ? now : undefined,
          failReason: to === 'FAILED' ? dto.failReason!.trim() : undefined,
        },
        include: DELIVERY_INCLUDE,
      });

      // Out with an order means not free; back from one, either way, means free
      // again.
      await tx.courier.update({
        where: { id: delivery!.courierId! },
        data: { isAvailable: to !== 'PICKED_UP' },
      });

      // The order follows the run: it is out once the courier takes it, and
      // done once it arrives. A failed run leaves the order where it was —
      // whether to re-send it or refund is the till's call, not ours.
      const orderStatus =
        to === 'PICKED_UP' ? 'OUT_FOR_DELIVERY' : to === 'DELIVERED' ? 'DELIVERED' : null;
      if (orderStatus) {
        await tx.order.update({
          where: { id: row.orderId },
          data: { orderStatus },
        });
      }

      return row;
    });

    if (to !== 'FAILED') {
      await this.orders.notifyOrderChanged(
        { id: updated.orderId, branchId: ctx.branchId, tableId: updated.order.tableId },
        'ORDER_UPDATED',
        this.asDelivery(updated),
      );
    }

    return this.asDelivery(updated);
  }

  // ----------------------------------------------------------------- helpers

  private async findOwnedCourier(id: string, branchId: string) {
    const courier = await this.prisma.courier.findFirst({
      where: { id, branchId },
      include: COURIER_INCLUDE,
    });
    if (!courier) httpFail(404, 'Courier not found');
    return courier!;
  }

  private inFlightCount(courierId: string): Promise<number> {
    return this.prisma.delivery.count({
      where: { courierId, status: { in: [...IN_FLIGHT] } },
    });
  }

  private asCourier(courier: CourierRow, activeDeliveries: number) {
    return {
      id: courier.id,
      userId: courier.user.id,
      phone: courier.user.phone,
      // The list is sorted and drawn by this, and an account created from a
      // phone alone has no name yet.
      name: courier.user.username ?? courier.user.phone,
      vehicleType: courier.vehicleType,
      isActive: courier.isActive,
      isAvailable: courier.isAvailable,
      isOnline: courier.isOnline,
      lat: courier.lat,
      lng: courier.lng,
      activeDeliveries,
    };
  }

  private asDelivery(delivery: DeliveryRow) {
    return {
      id: delivery.id,
      orderId: delivery.orderId,
      status: delivery.status,
      assignedAt: delivery.assignedAt,
      pickedUpAt: delivery.pickedUpAt,
      deliveredAt: delivery.deliveredAt,
      failedAt: delivery.failedAt,
      failReason: delivery.failReason,
      courier: delivery.courier ? this.asCourier(delivery.courier, 0) : null,
      order: delivery.order,
    };
  }
}

import { OrderJournalService } from '../order-journal/order-journal.service';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { PrismaService } from '../../common/prisma/prisma.service';
import { OrderEventsService } from '../realtime/order-events.service';
import type { RequestContext } from '../../common/types/request-context';
import type { CreateCourierDto, UpdateCourierDto } from './couriers.dto';

// FOOT is the app's word; ON_FOOT is the enum. Kept in step with the remote.
const VEHICLES: Record<string, 'BIKE' | 'CAR' | 'ON_FOOT'> = {
  BIKE: 'BIKE',
  CAR: 'CAR',
  FOOT: 'ON_FOOT',
  ON_FOOT: 'ON_FOOT',
};

/** Turkmenistan phone normalization — identical to the remote's, so a courier
 *  created here logs in to the remote courier app under the same number. */
function normalizePhone(raw: string): string {
  let p = (raw || '').replace(/[^\d+]/g, '');
  if (p.startsWith('00')) p = '+' + p.slice(2);
  if (!p.startsWith('+')) {
    if (p.startsWith('993')) p = '+' + p;
    else if (p.length === 8) p = '+993' + p;
    else p = '+' + p;
  }
  return p;
}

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
    private readonly journal: OrderJournalService,
  ) {}

  /** The branch's couriers. Active only by default (the assignment picker);
   *  pass includeInactive to get the full roster — the only way a courier taken
   *  off the line becomes visible again so PATCH can switch them back on. */
  async list(ctx: RequestContext, includeInactive = false) {
    const couriers = await this.prisma.courier.findMany({
      where: { branchId: ctx.branchId, ...(includeInactive ? {} : { isActive: true }) },
      include: { user: { select: { username: true, phone: true } } },
      orderBy: [{ isActive: 'desc' }, { isOnline: 'desc' }, { isAvailable: 'desc' }],
    });
    return couriers.map((c) => this.courierDto(c));
  }

  /** Create a courier for this branch: a login User (phone + password) plus a
   *  Courier profile, both of which sync up to the remote so the courier can
   *  sign in to the courier app. Mirrors the remote's create. */
  async create(ctx: RequestContext, dto: CreateCourierDto) {
    const phone = normalizePhone(dto.phone);
    if (await this.prisma.user.findUnique({ where: { phone } })) {
      throw new ConflictException('Phone already in use');
    }
    const courier = await this.prisma.$transaction(async (tx) => {
      const user = await tx.user.create({
        data: {
          tenantId: ctx.tenantId,
          phone,
          username: dto.name,
          passwordHash: await bcrypt.hash(dto.password, 10),
          mustChangePin: false,
        },
      });
      return tx.courier.create({
        data: {
          userId: user.id,
          branchId: ctx.branchId,
          vehicleType: VEHICLES[(dto.vehicle ?? 'BIKE').toUpperCase()] ?? 'BIKE',
        },
        include: { user: { select: { username: true, phone: true } } },
      });
    });
    return this.courierDto(courier);
  }

  /** Edit a courier — name/password live on the User, vehicle/active on the
   *  Courier. */
  async update(ctx: RequestContext, id: string, dto: UpdateCourierDto) {
    const existing = await this.require(ctx, id);

    const userData: { username?: string; isActive?: boolean; passwordHash?: string } = {};
    if (dto.name !== undefined) userData.username = dto.name;
    if (dto.isActive !== undefined) userData.isActive = dto.isActive;
    if (dto.password) userData.passwordHash = await bcrypt.hash(dto.password, 10);
    if (Object.keys(userData).length > 0) {
      await this.prisma.user.update({ where: { id: existing.userId }, data: userData });
    }

    const courierData: { vehicleType?: 'BIKE' | 'CAR' | 'ON_FOOT'; isActive?: boolean } = {};
    if (dto.vehicle !== undefined) {
      courierData.vehicleType = VEHICLES[dto.vehicle.toUpperCase()] ?? 'BIKE';
    }
    if (dto.isActive !== undefined) courierData.isActive = dto.isActive;

    const courier = await this.prisma.courier.update({
      where: { id },
      data: courierData,
      include: { user: { select: { username: true, phone: true } } },
    });
    return this.courierDto(courier);
  }

  /** Deactivate a courier (not deleted — deliveries reference it). */
  async remove(ctx: RequestContext, id: string) {
    const existing = await this.require(ctx, id);
    await this.prisma.$transaction([
      this.prisma.courier.update({ where: { id }, data: { isActive: false, isOnline: false } }),
      this.prisma.user.update({ where: { id: existing.userId }, data: { isActive: false } }),
    ]);
    return { ok: true as const };
  }

  private async require(ctx: RequestContext, id: string) {
    const c = await this.prisma.courier.findFirst({ where: { id, branchId: ctx.branchId } });
    if (!c) throw new NotFoundException('Courier not found');
    return c;
  }

  /** Attach a courier to a delivery order (directed assignment). Creates or
   *  replaces the Delivery as PENDING_ACCEPTANCE; the row syncs to the remote,
   *  which notifies the courier to accept or reject. Re-calling with a different
   *  courier is how a rejected delivery is reassigned. */
  async assign(ctx: RequestContext, orderId: string, courierId: string) {
    const order = await this.prisma.order.findFirst({
      where: { id: orderId, branchId: ctx.branchId },
      select: {
        id: true,
        branchId: true,
        tableId: true,
        orderType: true,
        orderStatus: true,
        sentAt: true,
        orderNumber: true,
      },
    });
    if (!order) throw new NotFoundException('Order not found');
    if (order.orderType !== 'DELIVERY') throw new BadRequestException('Not a delivery order');
    if (order.orderStatus === 'CLOSED' || order.orderStatus === 'CANCELLED') {
      throw new BadRequestException('Order is already closed');
    }
    // A courier was being handed orders nobody had accepted yet — the guest's
    // request, sitting at PENDING — and told to come and collect them. Read
    // off sentAt rather than a list of statuses: whatever the order does
    // afterwards, the kitchen having it is the thing that makes a delivery
    // real, and all three ways an order reaches the kitchen stamp it.
    if (!order.sentAt) {
      throw new BadRequestException(
        'This order has not gone to the kitchen yet — there is nothing to collect',
      );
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

    await this.journal.recordAfter(ctx, {
      action: 'courier.assigned',
      order: { id: order.id, orderNumber: order.orderNumber },
      details: { courier: courier.user?.username || courier.user?.phone || null, courierId },
    });
    await this.announce(order, 'DELIVERY_UPDATED');
    return this.forOrder(ctx, orderId);
  }

  /** Detach the courier — frees the order so another can be assigned. */
  async unassign(ctx: RequestContext, orderId: string) {
    const order = await this.prisma.order.findFirst({
      where: { id: orderId, branchId: ctx.branchId },
      select: { id: true, branchId: true, tableId: true, orderNumber: true },
    });
    if (!order) throw new NotFoundException('Order not found');
    const existing = await this.prisma.delivery.findUnique({ where: { orderId } });
    if (existing) {
      await this.prisma.delivery.update({
        where: { orderId },
        data: { courierId: null, status: 'REJECTED' },
      });
      await this.journal.recordAfter(ctx, {
        action: 'courier.unassigned',
        order: { id: order.id, orderNumber: order.orderNumber },
        details: { courierId: existing.courierId },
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
      // Why the courier could not deliver (NO_ANSWER / WRONG_ADDRESS /
      // REFUSED / OTHER, as the server writes it); null until it failed.
      failReason: delivery.failReason,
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
      failReason: delivery?.failReason ?? null,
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

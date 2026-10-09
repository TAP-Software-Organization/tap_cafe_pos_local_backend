import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { PrismaService } from '../../common/prisma/prisma.service';
import { SyncEngineService } from '../sync/sync-engine.service';
import { OutboxEntry } from '../sync/sync.types';
import { OrdersService } from './orders.service';
import { detached } from '../../common/detached';

/// Announces orders that arrive by replication rather than through the API.
///
/// A guest ordering from home reaches the remote server, and sync carries the
/// row into this branch's database with raw SQL — the only way to apply a row
/// whose table is data rather than code. Nothing in this process hears about
/// it: OrdersService is bypassed, so its push is never sent, and the capture
/// trigger stays silent on purpose, because writing a peer's change to the
/// outbox would send it straight back.
///
/// So the till showed a delivery order only to whoever thought to refresh.
/// This listens to the one place that does know — the applier — and turns an
/// order landing into the same push a locally created one sends.
@Injectable()
export class SyncedOrdersService implements OnModuleInit {
  private readonly log = new Logger(SyncedOrdersService.name);

  constructor(
    private readonly engine: SyncEngineService,
    private readonly orders: OrdersService,
    private readonly prisma: PrismaService,
  ) {}

  onModuleInit(): void {
    // Not `void`: the engine checks whether a handler handed back a promise
    // so it can catch what goes wrong in it, and `void` hands back undefined —
    // which left every failure in here unowned, and an unowned rejection ends
    // the process.
    this.engine.onApplied((entries) =>
      detached(this.log, 'announce applied orders', this.announce(entries)),
    );
  }

  private async announce(entries: OutboxEntry[]): Promise<void> {
    await this.numberArrivals(entries);
    // Only orders, and only ones that turned up: an order changing status on
    // the remote is not news the till needs to be interrupted for, and its
    // items arrive as rows of their own that would each announce the same
    // order again.
    const arrived = entries.filter((e) => e.tableName === 'orders' && e.op === 'INSERT');
    const ids = [
      ...new Set(arrived.map((e) => this.idOf(e)).filter((id): id is string => id !== null)),
    ];

    for (const id of ids) {
      try {
        const order = await this.prisma.order.findUnique({ where: { id } });
        if (!order) continue;
        await this.orders.notifyOrderChanged(
          order,
          // PENDING is a guest order waiting to be taken; anything else has
          // already been dealt with elsewhere and only needs to appear.
          order.orderStatus === 'PENDING' ? 'NEW_ORDER_PENDING' : 'ORDER_UPDATED',
          order,
        );
        this.log.log(`Order #${order.orderNumber} arrived by sync — staff notified`);
      } catch (err: any) {
        // Never let this fail the batch: the order is in the database either
        // way, and a missed banner is better than stalled replication.
        this.log.warn(`could not announce synced order ${id}: ${err?.message ?? err}`);
      }
    }

    await this.announceDeliveries(entries);
  }

  /// W-011: a guest order from home arrives without a public number — this
  /// box is the only allocator. Number it now, as an ordinary local write, so
  /// the capture trigger sends the number back to the remote and the guest's
  /// "#1042" appears. Also heals a number a last-write-wins update blanked.
  private async numberArrivals(entries: OutboxEntry[]): Promise<void> {
    if (!entries.some((e) => e.tableName === 'orders' && e.op !== 'DELETE')) return;
    try {
      const [{ n }] = await this.prisma.$queryRaw<{ n: number }[]>`SELECT assign_missing_public_numbers() AS n`;
      if (n) this.log.log(`numbered ${n} synced order(s)`);
    } catch (err: any) {
      // Next batch retries; never stall replication over a number.
      this.log.warn(`could not number synced orders: ${err?.message ?? err}`);
    }
  }

  /// A courier accepting, rejecting, starting or finishing happens on the remote
  /// and arrives here as a `deliveries` row (the order's own OUT_FOR_DELIVERY /
  /// DELIVERED status rides in on the order row separately). Neither goes through
  /// OrdersService, so — like a synced order — the delivery board would only see
  /// it on a manual refresh. Announce each changed delivery to the desk.
  private async announceDeliveries(entries: OutboxEntry[]): Promise<void> {
    const orderIds = [
      ...new Set(
        entries
          .filter((e) => e.tableName === 'deliveries' && (e.op === 'INSERT' || e.op === 'UPDATE'))
          .map((e) => (e.payload?.['order_id'] as string | undefined) ?? null)
          .filter((id): id is string => typeof id === 'string'),
      ),
    ];

    for (const orderId of orderIds) {
      try {
        const order = await this.prisma.order.findUnique({
          where: { id: orderId },
          select: { id: true, branchId: true, tableId: true, orderNumber: true },
        });
        if (!order) continue;
        const delivery = await this.prisma.delivery.findUnique({
          where: { orderId },
          include: {
            courier: { include: { user: { select: { username: true, phone: true } } } },
          },
        });
        await this.orders.notifyOrderChanged(order, 'DELIVERY_UPDATED', {
          orderId,
          status: delivery?.status ?? null,
          courier: delivery?.courier
            ? {
                id: delivery.courier.id,
                name: delivery.courier.user.username ?? delivery.courier.user.phone,
                phone: delivery.courier.user.phone,
                lat: delivery.courier.lat,
                lng: delivery.courier.lng,
              }
            : null,
        });
        this.log.log(`Delivery for order #${order.orderNumber} changed by sync — desk notified`);
      } catch (err: any) {
        this.log.warn(`could not announce synced delivery for ${orderId}: ${err?.message ?? err}`);
      }
    }
  }

  /// The primary key travels as canonical json — `{"id": "…"}`.
  private idOf(entry: OutboxEntry): string | null {
    try {
      const pk = JSON.parse(entry.rowPk) as Record<string, unknown>;
      const id = pk['id'];
      return typeof id === 'string' ? id : null;
    } catch {
      return null;
    }
  }
}

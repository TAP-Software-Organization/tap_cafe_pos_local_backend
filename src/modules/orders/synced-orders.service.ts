import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { PrismaService } from '../../common/prisma/prisma.service';
import { SyncEngineService } from '../sync/sync-engine.service';
import { OutboxEntry } from '../sync/sync.types';
import { OrdersService } from './orders.service';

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
    this.engine.onApplied((entries) => void this.announce(entries));
  }

  private async announce(entries: OutboxEntry[]): Promise<void> {
    // Only orders, and only ones that turned up: an order changing status on
    // the remote is not news the till needs to be interrupted for, and its
    // items arrive as rows of their own that would each announce the same
    // order again.
    const arrived = entries.filter((e) => e.tableName === 'orders' && e.op === 'INSERT');
    if (arrived.length === 0) return;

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

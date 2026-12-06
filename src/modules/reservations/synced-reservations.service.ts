import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { PrismaService } from '../../common/prisma/prisma.service';
import { SyncEngineService } from '../sync/sync-engine.service';
import { OutboxEntry } from '../sync/sync.types';
import { ReservationsService } from './reservations.service';
import { PreordersService } from './preorders.service';
import { detached } from '../../common/detached';

/// Announces bookings that arrive by replication rather than through the API.
///
/// A guest booking a table from home reaches the remote server, and sync
/// carries the row in with raw SQL — the only way to apply a row whose table
/// is data rather than code. Nothing in this process hears about it, so
/// without this the till would show the booking only to whoever thought to
/// refresh. The same hole orders had, plugged the same way.
@Injectable()
export class SyncedReservationsService implements OnModuleInit {
  private readonly log = new Logger(SyncedReservationsService.name);

  constructor(
    private readonly engine: SyncEngineService,
    private readonly reservations: ReservationsService,
    private readonly prisma: PrismaService,
    private readonly preorders: PreordersService,
  ) {}

  onModuleInit(): void {
    // Not `void`: the engine checks whether a handler handed back a promise
    // so it can catch what goes wrong in it, and `void` hands back undefined —
    // which left every failure in here unowned, and an unowned rejection ends
    // the process.
    this.engine.onApplied((entries) =>
      detached(this.log, 'announce applied reservations', this.announce(entries)),
    );
  }

  private async announce(entries: OutboxEntry[]): Promise<void> {
    const arrived = entries.filter((e) => e.tableName === 'reservations');
    if (arrived.length === 0) return;

    const seen = new Set<string>();
    for (const entry of arrived) {
      const id = this.idOf(entry);
      if (!id || seen.has(id)) continue;
      seen.add(id);

      try {
        const booking = await this.prisma.reservation.findUnique({ where: { id } });
        if (!booking) continue;
        await this.reservations.announce(
          booking,
          // A booking turning up is worth an alert; the same booking changing
          // on the remote only needs the card to catch up.
          entry.op === 'INSERT' ? 'RESERVATION_CREATED' : 'RESERVATION_UPDATED',
        );
        this.log.log(
          `Reservation for ${booking.customerNameSnapshot} arrived by sync — staff notified`,
        );
        // Seated on the remote (the cafe admin): the guests are at the table,
        // so their preorder goes to the kitchen now — once.
        await this.preorders.seatedElsewhere(booking);
      } catch (err: any) {
        // Never fail the batch: the booking is in the database either way, and
        // a missed banner beats stalled replication.
        this.log.warn(`could not announce synced reservation ${id}: ${err?.message ?? err}`);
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

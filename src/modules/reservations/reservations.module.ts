import { Module } from '@nestjs/common';
import { RealtimeModule } from '../realtime/realtime.module';
import { SyncModule } from '../sync/sync.module';
import { TablesModule } from '../tables/tables.module';
import { ReservationsController } from './reservations.controller';
import { ReservationsService } from './reservations.service';
import { SyncedReservationsService } from './synced-reservations.service';

@Module({
  imports: [RealtimeModule, SyncModule, TablesModule],
  controllers: [ReservationsController],
  providers: [ReservationsService, SyncedReservationsService],
  exports: [ReservationsService],
})
export class ReservationsModule {}

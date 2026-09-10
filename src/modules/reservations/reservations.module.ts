import { Module } from '@nestjs/common';
import { KitchenModule } from '../kitchen/kitchen.module';
import { RealtimeModule } from '../realtime/realtime.module';
import { SyncModule } from '../sync/sync.module';
import { TablesModule } from '../tables/tables.module';
import { ReservationsController } from './reservations.controller';
import { ReservationsService } from './reservations.service';
import { PreordersService } from './preorders.service';
import { SyncedReservationsService } from './synced-reservations.service';

@Module({
  imports: [KitchenModule, RealtimeModule, SyncModule, TablesModule],
  controllers: [ReservationsController],
  providers: [PreordersService, ReservationsService, SyncedReservationsService],
  exports: [ReservationsService],
})
export class ReservationsModule {}

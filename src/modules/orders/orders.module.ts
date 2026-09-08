import { Module } from '@nestjs/common';
import { KitchenModule } from '../kitchen/kitchen.module';
import { RealtimeModule } from '../realtime/realtime.module';
import { TablesModule } from '../tables/tables.module';
import { OrdersController } from './orders.controller';
import { OrdersService } from './orders.service';
import { SyncedOrdersService } from './synced-orders.service';
import { SyncModule } from '../sync/sync.module';

@Module({
  imports: [KitchenModule, RealtimeModule, TablesModule, SyncModule],
  controllers: [OrdersController],
  providers: [OrdersService, SyncedOrdersService],
  exports: [OrdersService],
})
export class OrdersModule {}

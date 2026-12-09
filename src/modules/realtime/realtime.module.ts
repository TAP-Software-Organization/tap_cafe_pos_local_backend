import { Module } from '@nestjs/common';
import { OrderEventsService } from './order-events.service';
import { RealtimeGateway } from './realtime.gateway';
import { KitchenScreensService } from './kitchen-screens.service';

@Module({
  providers: [RealtimeGateway, OrderEventsService, KitchenScreensService],
  exports: [RealtimeGateway, OrderEventsService, KitchenScreensService],
})
export class RealtimeModule {}

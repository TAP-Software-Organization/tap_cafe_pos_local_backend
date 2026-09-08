import { Module } from '@nestjs/common';
import { OrderEventsService } from './order-events.service';
import { RealtimeGateway } from './realtime.gateway';

@Module({
  providers: [RealtimeGateway, OrderEventsService],
  exports: [RealtimeGateway, OrderEventsService],
})
export class RealtimeModule {}

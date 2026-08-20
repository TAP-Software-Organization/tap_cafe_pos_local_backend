import { Module } from '@nestjs/common';
import { RealtimeModule } from '../realtime/realtime.module';
import { AutoPrintService } from './auto-print.service';
import { KitchenController } from './kitchen.controller';
import { KitchenService } from './kitchen.service';

@Module({
  imports: [RealtimeModule],
  controllers: [KitchenController],
  providers: [KitchenService, AutoPrintService],
  exports: [KitchenService, AutoPrintService],
})
export class KitchenModule {}

import { Module } from '@nestjs/common';
import { RealtimeModule } from '../realtime/realtime.module';
import { AutoPrintService } from './auto-print.service';
import { KitchenController } from './kitchen.controller';
import { KitchenService } from './kitchen.service';
import { ReceiptLogoController } from './receipt-logo.controller';
import { ReceiptLogoService } from './receipt-logo.service';

@Module({
  imports: [RealtimeModule],
  controllers: [KitchenController, ReceiptLogoController],
  providers: [KitchenService, AutoPrintService, ReceiptLogoService],
  exports: [KitchenService, AutoPrintService, ReceiptLogoService],
})
export class KitchenModule {}

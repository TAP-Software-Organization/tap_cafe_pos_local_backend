import { Module } from '@nestjs/common';
import { MenuController } from './menu.controller';
import { ImageUploadService } from './image-upload.service';
import { MenuService } from './menu.service';
import { RealtimeModule } from '../realtime/realtime.module';
import { StockModule } from '../stock/stock.module';

@Module({
  // The menu asks the ledger what the kitchen can still make (card #115).
  imports: [RealtimeModule, StockModule],
  controllers: [MenuController],
  providers: [MenuService, ImageUploadService],
  exports: [MenuService, ImageUploadService],
})
export class MenuModule {}

import { Module } from '@nestjs/common';
import { MenuController } from './menu.controller';
import { ImageUploadService } from './image-upload.service';
import { MenuService } from './menu.service';
import { RealtimeModule } from '../realtime/realtime.module';

@Module({
  imports: [RealtimeModule],
  controllers: [MenuController],
  providers: [MenuService, ImageUploadService],
  exports: [MenuService, ImageUploadService],
})
export class MenuModule {}

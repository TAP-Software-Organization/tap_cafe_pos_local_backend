import { Module } from '@nestjs/common';
import { MenuController } from './menu.controller';
import { ImageUploadService } from './image-upload.service';
import { MenuService } from './menu.service';

@Module({
  controllers: [MenuController],
  providers: [MenuService, ImageUploadService],
  exports: [MenuService, ImageUploadService],
})
export class MenuModule {}

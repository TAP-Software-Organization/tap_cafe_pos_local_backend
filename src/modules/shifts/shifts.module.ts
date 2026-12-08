import { Module } from '@nestjs/common';
import { ShiftsController } from './shifts.controller';
import { ShiftsService } from './shifts.service';
import { ShiftDrawerService } from './shift-drawer.service';

@Module({
  controllers: [ShiftsController],
  providers: [ShiftsService, ShiftDrawerService],
  exports: [ShiftsService, ShiftDrawerService],
})
export class ShiftsModule {}

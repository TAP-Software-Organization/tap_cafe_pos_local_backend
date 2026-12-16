import { Module } from '@nestjs/common';
import { ShiftsController } from './shifts.controller';
import { ShiftsService } from './shifts.service';
import { ShiftDrawerService } from './shift-drawer.service';
import { ShiftReportService } from './shift-report.service';

@Module({
  controllers: [ShiftsController],
  providers: [ShiftsService, ShiftDrawerService, ShiftReportService],
  exports: [ShiftsService, ShiftDrawerService, ShiftReportService],
})
export class ShiftsModule {}

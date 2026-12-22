import { Module } from '@nestjs/common';
import { ShiftsModule } from '../shifts/shifts.module';
import { StockAccessService } from '../stock/stock-access.service';
import { DashboardReportService } from './dashboard-report.service';
import { DebtsReportService } from './debts-report.service';
import { DeliveryReportsService } from './delivery-reports.service';
import { OfflineReportsController } from './offline-reports.controller';
import { ReportsController } from './reports.controller';
import { ReportsService } from './reports.service';
import { SalesReportsService } from './sales-reports.service';
import { StockReportsService } from './stock-reports.service';
import { ShiftCashService } from './shift-cash.service';

@Module({
  // Продажи смены считает ShiftReportService — тот же, что печатает ленту
  // при закрытии: одна правда на экран и на бумагу.
  imports: [ShiftsModule],
  controllers: [ReportsController, OfflineReportsController],
  providers: [
    ReportsService,
    SalesReportsService,
    DeliveryReportsService,
    DebtsReportService,
    StockReportsService,
    DashboardReportService,
    ShiftCashService,
    // Stateless (one Prisma read): who may see which storage places, the
    // same rule the stock screens use.
    StockAccessService,
  ],
})
export class ReportsModule {}

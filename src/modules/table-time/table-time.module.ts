import { Module } from '@nestjs/common';
import { OrdersModule } from '../orders/orders.module';
import { OrderJournalModule } from '../order-journal/order-journal.module';
import { TablesModule } from '../tables/tables.module';
import { TableTimeController } from './table-time.controller';
import { TableTimeService } from './table-time.service';

@Module({
  imports: [OrdersModule, TablesModule, OrderJournalModule],
  controllers: [TableTimeController],
  providers: [TableTimeService],
  exports: [TableTimeService],
})
export class TableTimeModule {}

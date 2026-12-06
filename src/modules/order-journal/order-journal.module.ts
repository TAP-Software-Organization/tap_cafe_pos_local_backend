import { Global, Module } from '@nestjs/common';
import { OrderJournalController } from './order-journal.controller';
import { OrderJournalService } from './order-journal.service';

/** Глобальный: журнал пишут заказы, оплаты, курьеры, брони, смены и столы. */
@Global()
@Module({
  controllers: [OrderJournalController],
  providers: [OrderJournalService],
  exports: [OrderJournalService],
})
export class OrderJournalModule {}

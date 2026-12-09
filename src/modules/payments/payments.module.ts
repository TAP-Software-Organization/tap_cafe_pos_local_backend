import { Module } from '@nestjs/common';
import { CustomersModule } from '../customers/customers.module';
import { KitchenModule } from '../kitchen/kitchen.module';
import { OrdersModule } from '../orders/orders.module';
import { TablesModule } from '../tables/tables.module';
import { StockModule } from '../stock/stock.module';
import { PaymentsController } from './payments.controller';
import { PaymentsService } from './payments.service';
import { DebtsController } from './debts.controller';
import { DebtsService } from './debts.service';

@Module({
  imports: [OrdersModule, TablesModule, StockModule, KitchenModule, CustomersModule],
  controllers: [PaymentsController, DebtsController],
  providers: [PaymentsService, DebtsService],
  // Команды кабинета (remote-commands) закрывают и аннулируют тем же кодом.
  exports: [PaymentsService, DebtsService],
})
export class PaymentsModule {}

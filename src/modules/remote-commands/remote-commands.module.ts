import { Module } from '@nestjs/common';
import { CouriersModule } from '../couriers/couriers.module';
import { CashMovementsModule } from '../cash-movements/cash-movements.module';
import { ShiftsModule } from '../shifts/shifts.module';
import { TablesModule } from '../tables/tables.module';
import { OrdersModule } from '../orders/orders.module';
import { PaymentsModule } from '../payments/payments.module';
import { SyncModule } from '../sync/sync.module';
import { RemoteCommandExecutor } from './remote-command.executor';
import { RemoteCommandsService } from './remote-commands.service';
import { ReviewController } from './review.controller';

/**
 * Команды кабинета (облако → бокс) и «На проверке». Отдельный модуль, чтобы
 * синк не зависел от заказов: синк только толкает, а исполняет этот модуль.
 */
@Module({
  imports: [OrdersModule, PaymentsModule, CouriersModule, CashMovementsModule, ShiftsModule, TablesModule, SyncModule],
  controllers: [ReviewController],
  providers: [RemoteCommandExecutor, RemoteCommandsService],
  exports: [RemoteCommandExecutor],
})
export class RemoteCommandsModule {}

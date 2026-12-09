import { Module } from '@nestjs/common';
import { ShiftsModule } from '../shifts/shifts.module';
import { CashMovementsController } from './cash-movements.controller';
import { CashMovementsService } from './cash-movements.service';

@Module({
  imports: [ShiftsModule],
  controllers: [CashMovementsController],
  providers: [CashMovementsService],
  // Команды кабинета (remote-commands) пишут деньги ящика тем же сервисом.
  exports: [CashMovementsService],
})
export class CashMovementsModule {}

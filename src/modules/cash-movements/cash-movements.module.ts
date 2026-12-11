import { Module } from '@nestjs/common';
import { ShiftsModule } from '../shifts/shifts.module';
import { CashMovementsController } from './cash-movements.controller';
import { CashMovementsService } from './cash-movements.service';
import { CashDesksController } from './cash-desks.controller';
import { CashDesksService } from './cash-desks.service';

@Module({
  imports: [ShiftsModule],
  controllers: [CashMovementsController, CashDesksController],
  providers: [CashMovementsService, CashDesksService],
  // Команды кабинета (remote-commands) пишут деньги ящика тем же сервисом.
  exports: [CashMovementsService, CashDesksService],
})
export class CashMovementsModule {}

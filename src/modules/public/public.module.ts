import { Module } from '@nestjs/common';
import { MenuModule } from '../menu/menu.module';
import { TablesModule } from '../tables/tables.module';
import { OrdersModule } from '../orders/orders.module';
import { PublicController } from './public.controller';

@Module({
  imports: [MenuModule, TablesModule, OrdersModule],
  controllers: [PublicController],
})
export class PublicModule {}

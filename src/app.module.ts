import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ThrottlerModule } from '@nestjs/throttler';
import { LocalBranchModule } from './common/local-branch/local-branch.service';
import { PrismaModule } from './common/prisma/prisma.module';
import { JwtConfigModule } from './common/jwt-config.module';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { AuthModule } from './modules/auth/auth.module';
import { IamModule } from './modules/iam/iam.module';
import { MenuModule } from './modules/menu/menu.module';
import { TablesModule } from './modules/tables/tables.module';
import { SettingsModule } from './modules/settings/settings.module';
import { ShiftsModule } from './modules/shifts/shifts.module';
import { CashMovementsModule } from './modules/cash-movements/cash-movements.module';
import { AccountingModule } from './modules/accounting/accounting.module';
import { OrdersModule } from './modules/orders/orders.module';
import { CouriersModule } from './modules/couriers/couriers.module';
import { CustomersModule } from './modules/customers/customers.module';
import { TableTimeModule } from './modules/table-time/table-time.module';
import { ReportsModule } from './modules/reports/reports.module';
import { ReservationsModule } from './modules/reservations/reservations.module';
import { KitchenModule } from './modules/kitchen/kitchen.module';
import { PaymentsModule } from './modules/payments/payments.module';
import { StockModule } from './modules/stock/stock.module';
import { PublicModule } from './modules/public/public.module';
import { PromotionsModule } from './modules/promotions/promotions.module';
import { SyncModule } from './modules/sync/sync.module';
import { LicenceModule } from './modules/licence/licence.module';
import { StaffPresenceModule } from './modules/staff-presence/staff-presence.module';
import { OrderJournalModule } from './modules/order-journal/order-journal.module';
import { RemoteCommandsModule } from './modules/remote-commands/remote-commands.module';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    PrismaModule,
    LocalBranchModule,
    JwtConfigModule,
    LicenceModule,
    StaffPresenceModule,
    OrderJournalModule,
    // Лимит запросов — только на вход (подбор PIN), не на всё подряд
    // (Расул, 10 Dec 2026): бокс стоит в зале, его спрашивают свои же
    // планшеты, кухня и касса, и блокировка частого устройства выглядела
    // как «нет связи». Сам лимит — у AuthController.
    ThrottlerModule.forRoot([{ name: 'default', ttl: 60_000, limit: 100 }]),
    AuthModule,
    IamModule,
    MenuModule,
    TablesModule,
    SettingsModule,
    ShiftsModule,
    CashMovementsModule,
    AccountingModule,
    OrdersModule,
    CouriersModule,
    CustomersModule,
    TableTimeModule,
    ReservationsModule,
    ReportsModule,
    KitchenModule,
    PaymentsModule,
    StockModule,
    PublicModule,
    PromotionsModule,
    SyncModule,
    RemoteCommandsModule,
  ],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule {}

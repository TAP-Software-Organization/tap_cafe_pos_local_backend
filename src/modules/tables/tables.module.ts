import { Module } from '@nestjs/common';
import { SyncModule } from '../sync/sync.module';
import { RealtimeModule } from '../realtime/realtime.module';
import { TablesController } from './tables.controller';
import { PublicTablesController } from './public-tables.controller';
import { TablesService } from './tables.service';

@Module({
  imports: [RealtimeModule, SyncModule],
  controllers: [TablesController, PublicTablesController],
  providers: [TablesService],
  exports: [TablesService],
})
export class TablesModule {}

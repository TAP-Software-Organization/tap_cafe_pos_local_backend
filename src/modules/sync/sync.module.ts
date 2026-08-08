import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SyncEngineService } from './sync-engine.service';
import { SyncClientService } from './sync-client.service';
import { SyncController } from './sync.controller';
import { buildSyncConfig, SYNC_CONFIG } from './sync.config';

/**
 * Wires the sync engine. On the local backend it runs as `client` (dials out
 * to the remote); the same module runs as `server` on the remote. PrismaModule
 * is @Global so the engine gets the shared PrismaService.
 */
@Module({
  controllers: [SyncController],
  providers: [
    {
      provide: SYNC_CONFIG,
      inject: [ConfigService],
      useFactory: (config: ConfigService) => buildSyncConfig(config),
    },
    SyncEngineService,
    SyncClientService,
  ],
  exports: [SyncEngineService, SyncClientService],
})
export class SyncModule {}

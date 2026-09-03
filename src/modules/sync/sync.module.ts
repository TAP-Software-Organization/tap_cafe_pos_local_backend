import { Module } from '@nestjs/common';
import { SyncEngineService } from './sync-engine.service';
import { SyncClientService } from './sync-client.service';
import { SyncNotifyService } from './sync-notify.service';
import { SyncTokensService } from './sync-tokens.service';
import { SyncGateway } from './sync.gateway';
import { SyncController } from './sync.controller';
import { buildSyncConfig, SYNC_CONFIG } from './sync.config';

/**
 * Wires the sync engine. On the local backend it runs as `client` (dials out
 * to the remote); the same module runs as `server` on the remote, where the
 * gateway accepts those sockets. PrismaModule is @Global so the engine gets the
 * shared PrismaService.
 *
 * Both roles are always provided — each one no-ops unless SYNC_ROLE selects it,
 * which keeps this file identical in both repositories.
 */
@Module({
  controllers: [SyncController],
  providers: [
    {
      provide: SYNC_CONFIG,
      useFactory: () => buildSyncConfig(),
    },
    SyncEngineService,
    SyncNotifyService,
    SyncTokensService,
    SyncClientService,
    SyncGateway,
  ],
  exports: [SyncEngineService, SyncClientService, SyncTokensService],
})
export class SyncModule {}

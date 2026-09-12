import { Module } from '@nestjs/common';
import { PrismaModule } from '../../common/prisma/prisma.module';
import { SyncEngineService } from './sync-engine.service';
import { SyncClientService } from './sync-client.service';
import { SyncNotifyService } from './sync-notify.service';
import { SyncTokensService } from './sync-tokens.service';
import { SyncGateway } from './sync.gateway';
import { SyncController } from './sync.controller';
import { SetupController } from './setup.controller';
import { ProvisioningService } from './provisioning.service';
import { ImageMirrorService } from './image-mirror.service';
import { buildSyncConfig, SYNC_CONFIG } from './sync.config';

/**
 * Wires the sync engine. On the local backend it runs as `client` (dials out
 * to the remote); the same module runs as `server` on the remote, where the
 * gateway accepts those sockets.
 *
 * PrismaModule is imported here rather than leaned on for being @Global: global
 * only means "available once someone imports it", and on the remote the host is
 * the gateway — a thin proxy to the microservices that never otherwise touches
 * the database. Nothing pulled Prisma into that graph, so the engine could not
 * be constructed and the gateway crash-looped on boot.
 *
 * Both roles are always provided — each one no-ops unless SYNC_ROLE selects it,
 * which keeps this file identical in both repositories.
 */
@Module({
  imports: [PrismaModule],
  controllers: [SyncController, SetupController],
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
    ProvisioningService,
    ImageMirrorService,
  ],
  exports: [SyncEngineService, SyncClientService, SyncTokensService, ImageMirrorService],
})
export class SyncModule {}

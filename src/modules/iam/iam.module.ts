import { Module } from '@nestjs/common';
import { SyncModule } from '../sync/sync.module';
import { IamController } from './iam.controller';
import { IamService } from './iam.service';

@Module({
  // The sync client asks the cloud whether a phone is free (8 Dec 2026).
  imports: [SyncModule],
  controllers: [IamController],
  providers: [IamService],
  exports: [IamService],
})
export class IamModule {}

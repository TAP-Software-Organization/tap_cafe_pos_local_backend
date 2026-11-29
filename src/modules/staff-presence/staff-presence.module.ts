import { Global, Module } from '@nestjs/common';
import { PresenceTracker } from './presence-tracker.service';
import { StaffPresenceController } from './staff-presence.controller';
import { StaffPresenceService } from './staff-presence.service';

/// Global: AuthGuard and the realtime gateway, used in every module, report
/// signs of life to the tracker.
@Global()
@Module({
  controllers: [StaffPresenceController],
  providers: [PresenceTracker, StaffPresenceService],
  exports: [PresenceTracker],
})
export class StaffPresenceModule {}

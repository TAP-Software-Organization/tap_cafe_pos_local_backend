import { Global, Module } from '@nestjs/common';
import { LICENCE_INBOX } from '../sync/sync.config';
import { LicenceController } from './licence.controller';
import { LicenceService } from './licence.service';
import { LICENCE_CLOCK, systemClock } from './licence-time';

/// Global so the sync client can ask for it as optional, by token: that code is
/// also the server's, where no licence exists and nothing is registered.
@Global()
@Module({
  controllers: [LicenceController],
  providers: [
    { provide: LICENCE_CLOCK, useFactory: systemClock },
    LicenceService,
    { provide: LICENCE_INBOX, useExisting: LicenceService },
  ],
  exports: [LicenceService, LICENCE_INBOX],
})
export class LicenceModule {}

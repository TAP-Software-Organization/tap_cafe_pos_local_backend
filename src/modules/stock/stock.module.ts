import { Module } from '@nestjs/common';

import { StockAccessService } from './stock-access.service';
import { StockAvailabilityService } from './stock-availability.service';
import { StockCatalogController } from './stock-catalog.controller';
import { StockCatalogService } from './stock-catalog.service';
import { StockCountService } from './stock-count.service';
import { StockController } from './stock.controller';
import { StockLedgerService } from './stock-ledger.service';
import { StockService } from './stock.service';

/// The stock ledger: what a cafe holds, and every move it made.
///
/// Exported rather than kept private, because the modules that cause stock to
/// move — payments closing a bill, orders cancelling one — write through it
/// inside their own transaction.
@Module({
  controllers: [StockController, StockCatalogController],
  providers: [
    StockAccessService,
    StockAvailabilityService,
    StockCatalogService,
    StockCountService,
    StockLedgerService,
    StockService,
  ],
  // The menu asks what the kitchen can still make; everything that moves
  // stock writes through the ledger inside its own transaction.
  // The menu writes a tech card while a dish is created, so it needs the
  // catalogue's own checks rather than a second copy of them.
  exports: [StockAvailabilityService, StockLedgerService, StockCatalogService],
})
export class StockModule {}

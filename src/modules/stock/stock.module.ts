import { Module } from '@nestjs/common';

import { StockController } from './stock.controller';
import { StockLedgerService } from './stock-ledger.service';
import { StockService } from './stock.service';

/// The stock ledger: what a cafe holds, and every move it made.
///
/// Exported rather than kept private, because the modules that cause stock to
/// move — payments closing a bill, orders cancelling one — write through it
/// inside their own transaction.
@Module({
  controllers: [StockController],
  providers: [StockLedgerService, StockService],
  exports: [StockLedgerService],
})
export class StockModule {}

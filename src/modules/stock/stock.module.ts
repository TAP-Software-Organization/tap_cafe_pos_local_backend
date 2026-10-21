import { Module } from '@nestjs/common';

import { StockLedgerService } from './stock-ledger.service';

/// The stock ledger: what a cafe holds, and every move it made.
///
/// Exported rather than kept private, because the modules that cause stock to
/// move — payments closing a bill, orders cancelling one — write through it
/// inside their own transaction.
@Module({
  providers: [StockLedgerService],
  exports: [StockLedgerService],
})
export class StockModule {}

import { Module } from '@nestjs/common';

import { AccountingController } from './accounting.controller';
import { AccountingService } from './accounting.service';
import { PayrollController } from './payroll.controller';
import { PayrollService } from './payroll.service';
import { ProfitService } from './profit.service';
import { StaffHoursService } from './staff-hours.service';

/**
 * «Бухгалтерия» на боксе (box 1.1.26, 9 Dec 2026): the cabinet's section, on
 * the till, without internet. Same routes under `accounting/…` as the cloud's
 * `restaurant/accounting/…`, same JSON. The services are the cloud's copies
 * (apps/gateway/src/modules/accounting): change one, change the other.
 *
 * Who writes what (docs/SYNC-CONTRACT.md, R11): categories and salary rates
 * are the cabinet's — read here; expenses, recurring templates and payroll
 * entries of this branch are written here and in the cabinet alike.
 */
@Module({
  controllers: [AccountingController, PayrollController],
  providers: [AccountingService, ProfitService, PayrollService, StaffHoursService],
})
export class AccountingModule {}

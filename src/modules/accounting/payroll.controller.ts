import { BadRequestException, Body, Controller, Delete, Get, Param, ParseUUIDPipe, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '../../common/guards/auth.guard';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { CurrentContext } from '../../common/decorators/current-context.decorator';
import type { RequestContext } from '../../common/types/request-context';

import { AccountingService } from './accounting.service';
import { PayrollEntryDto, SalaryRateDto } from './payroll.dto';
import { PayrollService } from './payroll.service';

const VIEW = ['accounting.view', 'accounting.manage'] as const;

/**
 * «Бухгалтерия → Зарплата» (phase 3, 8 Dec 2026). Reading needs
 * `accounting.view` (or `.manage`); rates, payouts and adjustments need
 * `accounting.manage` — no permission of its own: whoever keeps the
 * expenses already keeps the «Зарплата» expense a payout makes. Branch staff
 * cannot change their own pay (PayrollService.target).
 */
@ApiTags('accounting')
@ApiBearerAuth()
@Controller('accounting/payroll')
@UseGuards(AuthGuard, PermissionGuard)
export class PayrollController {
  constructor(
    private readonly accounting: AccountingService,
    private readonly payroll: PayrollService,
  ) {}

  /** `month` YYYY-MM (default this month); `branch` — for a company owner with no branch in view. */
  @Get()
  @RequirePermission(...VIEW)
  async sheet(@CurrentContext() ctx: RequestContext, @Query('month') month?: string, @Query('branch') branch?: string) {
    if (branch && !/^[0-9a-f-]{36}$/i.test(branch)) throw new BadRequestException('Bad id');
    return this.payroll.payroll(await this.accounting.scope(ctx), { month, branch });
  }

  @Post('rates')
  @RequirePermission('accounting.manage')
  async createRate(@CurrentContext() ctx: RequestContext, @Body() dto: SalaryRateDto) {
    return this.payroll.createRate(await this.accounting.scope(ctx), ctx.userId, dto);
  }

  @Delete('rates/:id')
  @RequirePermission('accounting.manage')
  async deleteRate(@CurrentContext() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.payroll.deleteRate(await this.accounting.scope(ctx), ctx.userId, id);
  }

  @Post('entries')
  @RequirePermission('accounting.manage')
  async createEntry(@CurrentContext() ctx: RequestContext, @Body() dto: PayrollEntryDto) {
    return this.payroll.createEntry(await this.accounting.scope(ctx), ctx.userId, dto);
  }

  @Delete('entries/:id')
  @RequirePermission('accounting.manage')
  async deleteEntry(@CurrentContext() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.payroll.deleteEntry(await this.accounting.scope(ctx), ctx.userId, id);
  }

  @Post('entries/:id/restore')
  @RequirePermission('accounting.manage')
  async restoreEntry(@CurrentContext() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.payroll.restoreEntry(await this.accounting.scope(ctx), ctx.userId, id);
  }
}

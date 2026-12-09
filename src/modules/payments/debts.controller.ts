import { Body, Controller, Get, Param, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '../../common/guards/auth.guard';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { CurrentContext } from '../../common/decorators/current-context.decorator';
import type { RequestContext } from '../../common/types/request-context';
import { DebtsService } from './debts.service';
import {
  CloseAsDebtDto,
  DebtorSearchDto,
  DebtQueryDto,
  RepayDebtDto,
  TransferDebtDto,
  UnlinkDebtDto,
} from './dto/debt.dto';

/// «В долг» at the till. Putting a bill on a tab is `orders.debt`; seeing the
/// tabs and taking money towards one is the cashier's ordinary
/// `payments.capture` — it is money into today's drawer like any other.
/// Moving a debt to someone else or taking it off its person decides who
/// owes, the same decision as putting the bill on a tab: `orders.debt`.
@ApiTags('debts')
@Controller()
@UseGuards(AuthGuard, PermissionGuard)
@ApiBearerAuth()
export class DebtsController {
  constructor(private readonly debts: DebtsService) {}

  @Get('debts/debtors')
  @RequirePermission('orders.debt')
  @ApiOperation({ summary: 'Customers and staff to put a bill on' })
  debtors(@CurrentContext() ctx: RequestContext, @Query() query: DebtorSearchDto) {
    return this.debts.debtors(ctx, query.q);
  }

  @Post('orders/:id/debt')
  @RequirePermission('orders.debt')
  @ApiOperation({ summary: 'Close the order as a debt of a customer or a staff member' })
  closeAsDebt(
    @CurrentContext() ctx: RequestContext,
    @Param('id') orderId: string,
    @Body() dto: CloseAsDebtDto,
  ) {
    return this.debts.closeAsDebt(ctx, orderId, dto);
  }

  @Get('debts')
  @RequirePermission('payments.capture')
  @ApiOperation({ summary: 'Debts of this branch: open by default' })
  list(@CurrentContext() ctx: RequestContext, @Query() query: DebtQueryDto) {
    return this.debts.list(ctx, query);
  }

  @Get('debts/:id')
  @RequirePermission('payments.capture')
  get(@CurrentContext() ctx: RequestContext, @Param('id') id: string) {
    return this.debts.get(ctx, id);
  }

  @Post('debts/:id/payments')
  @RequirePermission('payments.capture')
  @ApiOperation({ summary: 'Take cash or card towards a debt, in the open shift' })
  repay(
    @CurrentContext() ctx: RequestContext,
    @Param('id') id: string,
    @Body() dto: RepayDebtDto,
  ) {
    return this.debts.repay(ctx, id, dto);
  }

  @Post('debts/:id/transfer')
  @RequirePermission('orders.debt')
  @ApiOperation({ summary: 'Put what is still owed on another guest or staff member' })
  transfer(
    @CurrentContext() ctx: RequestContext,
    @Param('id') id: string,
    @Body() dto: TransferDebtDto,
  ) {
    return this.debts.transfer(ctx, id, dto);
  }

  @Post('debts/:id/unlink')
  @RequirePermission('orders.debt')
  @ApiOperation({ summary: 'Take the debt off its person: it stays the order debt' })
  unlink(
    @CurrentContext() ctx: RequestContext,
    @Param('id') id: string,
    @Body() dto: UnlinkDebtDto,
  ) {
    return this.debts.unlink(ctx, id, dto);
  }
}

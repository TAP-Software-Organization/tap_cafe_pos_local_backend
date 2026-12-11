import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '../../common/guards/auth.guard';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { CurrentContext } from '../../common/decorators/current-context.decorator';
import type { RequestContext } from '../../common/types/request-context';
import { CashDesksService } from './cash-desks.service';
import { CashTransferQueryDto, CreateCashTransferDto, DecideCashTransferDto } from './dto/cash-desk.dto';

/// Кассы филиала и переводы между ними (11 дек 2026). Те же права, что у денег
/// ящика: `accounting.till_cash` — двигать деньги, `accounting.view` — смотреть.
@ApiTags('cash-desks')
@Controller('cash-desks')
@UseGuards(AuthGuard, PermissionGuard)
@ApiBearerAuth()
export class CashDesksController {
  constructor(private readonly desks: CashDesksService) {}

  @Get()
  @RequirePermission('accounting.till_cash', 'accounting.view')
  @ApiOperation({ summary: 'Cash desks with their balance; the shift drawer first' })
  list(@CurrentContext() ctx: RequestContext) {
    return this.desks.list(ctx);
  }

  @Get('transfers')
  @RequirePermission('accounting.till_cash', 'accounting.view')
  @ApiOperation({ summary: 'Transfers between cash desks, newest first' })
  transfers(@CurrentContext() ctx: RequestContext, @Query() query: CashTransferQueryDto) {
    return this.desks.transfers(ctx, query);
  }

  @Post('transfers')
  @RequirePermission('accounting.till_cash')
  @ApiOperation({ summary: 'Hand money to another cash desk; it arrives when its holder accepts' })
  create(@CurrentContext() ctx: RequestContext, @Body() dto: CreateCashTransferDto) {
    return this.desks.create(ctx, dto);
  }

  @Post('transfers/:id/accept')
  @RequirePermission('accounting.till_cash')
  accept(@CurrentContext() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: DecideCashTransferDto) {
    return this.desks.accept(ctx, id, dto);
  }

  @Post('transfers/:id/reject')
  @RequirePermission('accounting.till_cash')
  reject(@CurrentContext() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: DecideCashTransferDto) {
    return this.desks.reject(ctx, id, dto);
  }

  @Post('transfers/:id/cancel')
  @RequirePermission('accounting.till_cash')
  cancel(@CurrentContext() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: DecideCashTransferDto) {
    return this.desks.cancel(ctx, id, dto);
  }
}

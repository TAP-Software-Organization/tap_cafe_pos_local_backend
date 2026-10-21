import { Body, Controller, Get, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';

import { CurrentContext } from '../../common/decorators/current-context.decorator';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { AuthGuard } from '../../common/guards/auth.guard';
import { PermissionGuard } from '../../common/guards/permission.guard';
import type { RequestContext } from '../../common/types/request-context';
import { CreateProductionDto } from './dto/create-production.dto';
import { ReceiveGoodsDto } from './dto/receive-goods.dto';
import { StockService } from './stock.service';

/// The till's window on the stock ledger.
///
/// Guarded by `menu.manage` for now: a branch admin keeps the recipes and
/// records what was made. A permission of its own belongs with the receiving
/// and write-off screens (card #114), where a cashier needs one and a cook
/// does not.
@ApiTags('stock')
@Controller('stock')
@UseGuards(AuthGuard, PermissionGuard)
@ApiBearerAuth()
export class StockController {
  constructor(private readonly stock: StockService) {}

  @Get('producibles')
  @RequirePermission('menu.manage')
  @ApiOperation({ summary: 'Semi-finished goods the kitchen can make, with their recipe and stock' })
  producibles(@CurrentContext() ctx: RequestContext) {
    return this.stock.producibles(ctx.branchId);
  }

  @Get('receiving-options')
  @RequirePermission('menu.manage')
  @ApiOperation({ summary: 'What a receiving line can name: products, their purchase units, suppliers, places' })
  receivingOptions(@CurrentContext() ctx: RequestContext) {
    return this.stock.receivingOptions(ctx.branchId);
  }

  @Post('receive')
  @RequirePermission('menu.manage')
  @ApiOperation({ summary: 'Goods came in on a supplier invoice: the invoice and the stock, together' })
  receive(@CurrentContext() ctx: RequestContext, @Body() dto: ReceiveGoodsDto) {
    return this.stock.receive(ctx, dto);
  }

  @Post('production')
  @RequirePermission('menu.manage')
  @ApiOperation({ summary: 'Record a batch: ingredients out, the semi-finished good in' })
  produce(@CurrentContext() ctx: RequestContext, @Body() dto: CreateProductionDto) {
    return this.stock.produce(ctx, dto);
  }
}

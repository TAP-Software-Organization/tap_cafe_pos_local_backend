import { Body, Controller, Get, Param, Patch, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';

import { CurrentContext } from '../../common/decorators/current-context.decorator';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { AuthGuard } from '../../common/guards/auth.guard';
import { PermissionGuard } from '../../common/guards/permission.guard';
import type { RequestContext } from '../../common/types/request-context';
import { CreateProductionDto } from './dto/create-production.dto';
import { ReceiveGoodsDto } from './dto/receive-goods.dto';
import { SaveCountDto, StartCountDto } from './dto/stock-count.dto';
import { TransferDto, WriteOffDto } from './dto/stock-ops.dto';
import { StockCountService } from './stock-count.service';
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
  constructor(
    private readonly stock: StockService,
    private readonly counts: StockCountService,
  ) {}

  @Get('producibles')
  @RequirePermission('menu.manage')
  @ApiOperation({ summary: 'Semi-finished goods the kitchen can make, with their recipe and stock' })
  producibles(@CurrentContext() ctx: RequestContext) {
    return this.stock.producibles(ctx.branchId);
  }

  @Get('balances')
  @RequirePermission('menu.manage')
  @ApiOperation({ summary: 'What the branch holds, what it is worth, and what is running low' })
  balances(@CurrentContext() ctx: RequestContext) {
    return this.stock.balances(ctx.branchId);
  }

  @Post('write-off')
  @RequirePermission('menu.manage')
  @ApiOperation({ summary: 'Something is gone and nobody sold it' })
  writeOff(@CurrentContext() ctx: RequestContext, @Body() dto: WriteOffDto) {
    return this.stock.writeOff(ctx, dto);
  }

  @Post('transfer')
  @RequirePermission('menu.manage')
  @ApiOperation({ summary: 'Stock moves from one place in the branch to another' })
  transfer(@CurrentContext() ctx: RequestContext, @Body() dto: TransferDto) {
    return this.stock.transfer(ctx, dto);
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

  // ----- stocktaking (card #115) -----

  @Get('counts')
  @RequirePermission('menu.manage')
  @ApiOperation({ summary: 'Counts this branch has made, newest first' })
  listCounts(@CurrentContext() ctx: RequestContext) {
    return this.counts.list(ctx.branchId);
  }

  @Post('counts')
  @RequirePermission('menu.manage')
  @ApiOperation({ summary: 'Open a count sheet: every product, and what the books say' })
  startCount(@CurrentContext() ctx: RequestContext, @Body() dto: StartCountDto) {
    return this.counts.start(ctx, dto);
  }

  @Get('counts/:id')
  @RequirePermission('menu.manage')
  @ApiOperation({ summary: 'A count and what has been typed into it' })
  getCount(@CurrentContext() ctx: RequestContext, @Param('id') id: string) {
    return this.counts.get(ctx.branchId, id);
  }

  @Patch('counts/:id')
  @RequirePermission('menu.manage')
  @ApiOperation({ summary: 'Save the sheet as it stands — the whole sheet, every time' })
  saveCount(
    @CurrentContext() ctx: RequestContext,
    @Param('id') id: string,
    @Body() dto: SaveCountDto,
  ) {
    return this.counts.save(ctx, id, dto);
  }

  @Post('counts/:id/post')
  @RequirePermission('menu.manage')
  @ApiOperation({ summary: 'Post it: one movement per difference, with its reason' })
  postCount(@CurrentContext() ctx: RequestContext, @Param('id') id: string) {
    return this.counts.post(ctx, id);
  }
}

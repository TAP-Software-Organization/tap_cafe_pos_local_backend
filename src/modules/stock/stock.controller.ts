import { Body, Controller, Get, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';

import { CurrentContext } from '../../common/decorators/current-context.decorator';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { AuthGuard } from '../../common/guards/auth.guard';
import { PermissionGuard } from '../../common/guards/permission.guard';
import type { RequestContext } from '../../common/types/request-context';
import { CreateProductionDto } from './dto/create-production.dto';
import { CountQueryDto, InvoiceQueryDto } from './dto/stock-history.dto';
import { MovementQueryDto } from './dto/stock-movements.dto';
import { ReceiveGoodsDto } from './dto/receive-goods.dto';
import { SaveCountDto, StartCountDto } from './dto/stock-count.dto';
import { TransferDto, WriteOffDto } from './dto/stock-ops.dto';
import { StockCountService } from './stock-count.service';
import { StockService } from './stock.service';

/// The till's window on the stock ledger.
///
/// Reading is `stock.view`, writing a movement is `stock.move` (card #134):
/// taking a delivery, writing off a broken crate, moving a sack to the bar
/// and counting the shelf are one job, and the person who does it is not
/// necessarily the one who names new ingredients.
///
/// `menu.manage` no longer opens the store room (Rasul, 11 Dec 2026): a
/// branch admin edits the menu but does not see stock. Every role that needs
/// stock has held stock.* since October.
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
  @RequirePermission('stock.view', 'stock.move')
  @ApiOperation({ summary: 'Semi-finished goods the kitchen can make, with their recipe and stock' })
  producibles(@CurrentContext() ctx: RequestContext) {
    return this.stock.producibles(ctx);
  }

  @Get('balances')
  @RequirePermission('stock.view', 'stock.move')
  @ApiOperation({ summary: 'What the branch holds, what it is worth, and what is running low' })
  balances(@CurrentContext() ctx: RequestContext) {
    return this.stock.balances(ctx);
  }

  @Get('movements')
  @RequirePermission('stock.view', 'stock.move')
  @ApiOperation({ summary: 'What happened to the stock: every movement, newest first' })
  movements(@CurrentContext() ctx: RequestContext, @Query() query: MovementQueryDto) {
    return this.stock.movements(ctx, query);
  }

  @Post('write-off')
  @RequirePermission('stock.move')
  @ApiOperation({ summary: 'Something is gone and nobody sold it' })
  writeOff(@CurrentContext() ctx: RequestContext, @Body() dto: WriteOffDto) {
    return this.stock.writeOff(ctx, dto);
  }

  @Post('transfer')
  @RequirePermission('stock.move')
  @ApiOperation({ summary: 'Stock moves from one place in the branch to another' })
  transfer(@CurrentContext() ctx: RequestContext, @Body() dto: TransferDto) {
    return this.stock.transfer(ctx, dto);
  }

  @Get('receiving-options')
  @RequirePermission('stock.view', 'stock.move')
  @ApiOperation({ summary: 'What a receiving line can name: products, their purchase units, suppliers, places' })
  receivingOptions(@CurrentContext() ctx: RequestContext) {
    return this.stock.receivingOptions(ctx);
  }

  @Post('receive')
  @RequirePermission('stock.move')
  @ApiOperation({ summary: 'Goods came in on a supplier invoice: the invoice and the stock, together' })
  receive(@CurrentContext() ctx: RequestContext, @Body() dto: ReceiveGoodsDto) {
    return this.stock.receive(ctx, dto);
  }

  @Post('production')
  @RequirePermission('stock.move')
  @ApiOperation({ summary: 'Record a batch: ingredients out, the semi-finished good in' })
  produce(@CurrentContext() ctx: RequestContext, @Body() dto: CreateProductionDto) {
    return this.stock.produce(ctx, dto);
  }

  // ----- приходы, какими они были (Расул, 16 дек 2026) -----

  @Get('invoices')
  @RequirePermission('stock.view', 'stock.move')
  @ApiOperation({ summary: 'Deliveries this branch took in, newest first' })
  listInvoices(@CurrentContext() ctx: RequestContext, @Query() query: InvoiceQueryDto) {
    return this.stock.invoices(ctx, query);
  }

  @Get('invoices/:id')
  @RequirePermission('stock.view', 'stock.move')
  @ApiOperation({ summary: 'One delivery: what came in, how much of it and at what price' })
  getInvoice(@CurrentContext() ctx: RequestContext, @Param('id') id: string) {
    return this.stock.invoice(ctx, id);
  }

  // ----- stocktaking (card #115) -----

  @Get('counts')
  @RequirePermission('stock.view', 'stock.move')
  @ApiOperation({ summary: 'Counts this branch has made, newest first' })
  listCounts(@CurrentContext() ctx: RequestContext, @Query() query: CountQueryDto) {
    return this.counts.list(ctx, query);
  }

  @Post('counts')
  @RequirePermission('stock.move')
  @ApiOperation({ summary: 'Open a count sheet: every product, and what the books say' })
  startCount(@CurrentContext() ctx: RequestContext, @Body() dto: StartCountDto) {
    return this.counts.start(ctx, dto);
  }

  @Get('counts/:id')
  @RequirePermission('stock.view', 'stock.move')
  @ApiOperation({ summary: 'A count and what has been typed into it' })
  getCount(@CurrentContext() ctx: RequestContext, @Param('id') id: string) {
    return this.counts.get(ctx, id);
  }

  @Patch('counts/:id')
  @RequirePermission('stock.move')
  @ApiOperation({ summary: 'Save the sheet as it stands — the whole sheet, every time' })
  saveCount(
    @CurrentContext() ctx: RequestContext,
    @Param('id') id: string,
    @Body() dto: SaveCountDto,
  ) {
    return this.counts.save(ctx, id, dto);
  }

  @Post('counts/:id/post')
  @RequirePermission('stock.move')
  @ApiOperation({ summary: 'Post it: one movement per difference, with its reason' })
  postCount(@CurrentContext() ctx: RequestContext, @Param('id') id: string) {
    return this.counts.post(ctx, id);
  }
}

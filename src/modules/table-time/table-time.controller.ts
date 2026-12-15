import { Body, Controller, Delete, Get, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '../../common/guards/auth.guard';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { CurrentContext } from '../../common/decorators/current-context.decorator';
import type { RequestContext } from '../../common/types/request-context';
import {
  CreateTariffDto,
  ExtendSessionDto,
  MoveSessionDto,
  PauseSessionDto,
  RoundDto,
  SessionBillDto,
  SettleDto,
  StartSessionDto,
  UpdateTariffDto,
} from './table-time.dto';
import { TableTimeService } from './table-time.service';

/**
 * Время стола: бильярд и всё, что продаётся часами.
 *
 * Права: открыть и закрыть сеанс, перенести игру, продлить оплаченное время —
 * `orders.table_time` (кассир за стойкой это и делает). Пауза —
 * `orders.table_time_fix`: по деньгам это ручная скидка, и давать её кассиру
 * значит сделать бесплатную игру делом одной кнопки.
 */
@ApiTags('table-time')
@Controller('table-time')
@UseGuards(AuthGuard, PermissionGuard)
@ApiBearerAuth()
export class TableTimeController {
  constructor(private readonly time: TableTimeService) {}

  @Get('tariffs')
  @RequirePermission('orders.view')
  @ApiOperation({ summary: 'Цены часа: правила филиала, залов и столов' })
  tariffs(@CurrentContext() ctx: RequestContext) {
    return this.time.tariffs(ctx.branchId);
  }

  @Post('tariffs')
  @RequirePermission('settings.manage')
  @ApiOperation({ summary: 'Завести правило цены' })
  createTariff(@CurrentContext() ctx: RequestContext, @Body() dto: CreateTariffDto) {
    return this.time.createTariff(ctx, dto);
  }

  @Patch('tariffs/:id')
  @RequirePermission('settings.manage')
  @ApiOperation({ summary: 'Поправить правило цены' })
  updateTariff(
    @CurrentContext() ctx: RequestContext,
    @Param('id') id: string,
    @Body() dto: UpdateTariffDto,
  ) {
    return this.time.updateTariff(ctx, id, dto);
  }

  @Delete('tariffs/:id')
  @RequirePermission('settings.manage')
  @ApiOperation({ summary: 'Убрать правило цены' })
  deleteTariff(@CurrentContext() ctx: RequestContext, @Param('id') id: string) {
    return this.time.deleteTariff(ctx, id);
  }

  @Get('board')
  @RequirePermission('orders.view')
  @ApiOperation({
    summary: 'Живая доска: что сейчас на столах — время, сумма, оплаченный предел',
  })
  board(@CurrentContext() ctx: RequestContext) {
    return this.time.board(ctx);
  }

  @Get('report')
  @RequirePermission('reports.view')
  @ApiOperation({ summary: 'Отчёт по столам: часы, загрузка, выручка времени и еды' })
  report(
    @CurrentContext() ctx: RequestContext,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    return this.time.report(ctx, { from, to });
  }

  @Get('sessions')
  @RequirePermission('orders.view')
  @ApiOperation({ summary: 'Сеансы стола: разобрать спор с гостем' })
  history(
    @CurrentContext() ctx: RequestContext,
    @Query('tableId') tableId?: string,
    @Query('limit') limit?: string,
  ) {
    return this.time.history(ctx, { tableId, limit: limit ? Number(limit) : undefined });
  }

  @Post('sessions')
  @RequirePermission('orders.table_time')
  @ApiOperation({ summary: 'Открыть стол: время пошло, счёт открыт' })
  start(@CurrentContext() ctx: RequestContext, @Body() dto: StartSessionDto) {
    return this.time.start(ctx, dto);
  }

  @Post('sessions/:id/pause')
  @RequirePermission('orders.table_time_fix')
  @ApiOperation({ summary: 'Остановить время: погас свет, сломался кий' })
  pause(
    @CurrentContext() ctx: RequestContext,
    @Param('id') id: string,
    @Body() dto: PauseSessionDto,
  ) {
    return this.time.pause(ctx, id, dto);
  }

  @Post('sessions/:id/resume')
  @RequirePermission('orders.table_time_fix')
  @ApiOperation({ summary: 'Время пошло снова' })
  resume(@CurrentContext() ctx: RequestContext, @Param('id') id: string) {
    return this.time.resume(ctx, id);
  }

  @Post('sessions/:id/extend')
  @RequirePermission('orders.table_time')
  @ApiOperation({ summary: 'Гость оплатил ещё время' })
  extend(
    @CurrentContext() ctx: RequestContext,
    @Param('id') id: string,
    @Body() dto: ExtendSessionDto,
  ) {
    return this.time.extend(ctx, id, dto);
  }

  @Post('sessions/:id/move')
  @RequirePermission('orders.table_time')
  @ApiOperation({ summary: 'Перенести игру на другой стол, не теряя времени' })
  move(
    @CurrentContext() ctx: RequestContext,
    @Param('id') id: string,
    @Body() dto: MoveSessionDto,
  ) {
    return this.time.move(ctx, id, dto);
  }

  @Post('sessions/:id/stop')
  @RequirePermission('orders.table_time')
  @ApiOperation({ summary: 'Время кончилось: счёт за игру ложится в счёт стола' })
  stop(@CurrentContext() ctx: RequestContext, @Param('id') id: string) {
    return this.time.stop(ctx, id);
  }

  @Post('sessions/:id/bill')
  @RequirePermission('orders.table_time')
  @ApiOperation({ summary: 'Перенести игру на счёт другого стола или на отдельный счёт' })
  bill(
    @CurrentContext() ctx: RequestContext,
    @Param('id') id: string,
    @Body() dto: SessionBillDto,
  ) {
    return this.time.setBill(ctx, id, dto.orderId);
  }

  @Post('sessions/:id/round')
  @RequirePermission('orders.table_time')
  @ApiOperation({ summary: 'Партия кончилась: записать её время на того, кто платит' })
  round(@CurrentContext() ctx: RequestContext, @Param('id') id: string, @Body() dto: RoundDto) {
    return this.time.round(ctx, id, dto.payers);
  }

  @Delete('sessions/:id/round')
  @RequirePermission('orders.table_time')
  @ApiOperation({ summary: 'Отменить последнюю отметку партии' })
  undoRound(@CurrentContext() ctx: RequestContext, @Param('id') id: string) {
    return this.time.undoRound(ctx, id);
  }

  @Get('orders/:orderId')
  @RequirePermission('orders.view')
  @ApiOperation({ summary: 'Игры счёта: время, партии, кто уже рассчитался' })
  ofOrder(@CurrentContext() ctx: RequestContext, @Param('orderId') orderId: string) {
    return this.time.ofOrder(ctx, orderId);
  }

  @Post('orders/:orderId/settle/preview')
  @RequirePermission('orders.table_time')
  @ApiOperation({ summary: 'Сколько заплатит за время гость, который уходит' })
  settlePreview(
    @CurrentContext() ctx: RequestContext,
    @Param('orderId') orderId: string,
    @Body() dto: SettleDto,
  ) {
    return this.time.settlePreview(ctx, orderId, dto);
  }

  @Post('orders/:orderId/settle')
  @RequirePermission('orders.table_time')
  @ApiOperation({ summary: 'Рассчитать уходящего гостя отдельным счётом, игра идёт дальше' })
  settle(
    @CurrentContext() ctx: RequestContext,
    @Param('orderId') orderId: string,
    @Body() dto: SettleDto,
  ) {
    return this.time.settle(ctx, orderId, dto);
  }
}

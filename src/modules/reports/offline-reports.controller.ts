import { BadRequestException, Controller, Get, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '../../common/guards/auth.guard';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { CurrentContext } from '../../common/decorators/current-context.decorator';
import type { RequestContext } from '../../common/types/request-context';
import { StockAccessService } from '../stock/stock-access.service';
import { DashboardReportService } from './dashboard-report.service';
import { DebtsReportService } from './debts-report.service';
import { DeliveryReportsService } from './delivery-reports.service';
import { SalesReportsService, dayStartLabel, type TimeQuery } from './sales-reports.service';
import { ShiftCashService } from './shift-cash.service';
import { PrismaService } from '../../common/prisma/prisma.service';
import { StockReportsService } from './stock-reports.service';

/**
 * Every report of the cloud cabinet, served by the box from its own database,
 * so the till shows them with the internet down (Rasul, 8 Dec 2026: «добавь
 * все отчеты которые в онлайн админке в локальную кассу»).
 *
 * Same query parameters and the same JSON as the cloud routes they copy
 * (box 1.1.16 on: the optional hours `timeFrom`/`timeTo`/`timeMode` too, and
 * `period.timeFrom/timeTo/timeMode` in the answer — the till hides its hour
 * filter from a box that does not send them back):
 *   /reports/{sales,dishes,staff,cancellations,events,delivery,debts}
 *     ← GET /restaurant/reports/… (sales-reports / delivery-reports controllers)
 *   /reports/stock/{balances,movements,waste,turnover}
 *     ← GET /restaurant/stock/reports/… (stock-admin.controller)
 *   /reports/dashboard?range=today|7d|30d
 *     ← GET /restaurant/analytics/dashboard (the cabinet's «Сводка»)
 *   /reports/shift-cash, /reports/shifts, /reports/settings (box 1.1.20 on)
 *     ← GET /restaurant/accounting/shift-cash, …/accounting/shifts,
 *       /restaurant/reports/settings (shift-cash.controller) — «Касса за день /
 *       смену»; every period report also takes `shiftIds=a,b` («по сменам»)
 * so one screen in the app reads either side. The branch is always the
 * session's: a box serves one branch.
 *
 * Read only. No subscription switch here (the cloud's @OwnerReport): the box
 * has its own licence check, and these are the cafe's own figures.
 */
@ApiTags('reports')
@Controller('reports')
@UseGuards(AuthGuard, PermissionGuard)
@ApiBearerAuth()
export class OfflineReportsController {
  constructor(
    private readonly sales: SalesReportsService,
    private readonly delivery: DeliveryReportsService,
    private readonly debtsReport: DebtsReportService,
    private readonly stock: StockReportsService,
    private readonly dashboardReport: DashboardReportService,
    private readonly access: StockAccessService,
    private readonly shiftCash: ShiftCashService,
    private readonly prisma: PrismaService,
  ) {}

  /// «Касса за день / смену»: по каждой смене — система, ожидалось,
  /// пересчитано, разница (объяснено / не объяснено), реальные деньги; итог
  /// дня. from/to — рабочие дни филиала, или shiftIds=a,b.
  @Get('shift-cash')
  @RequirePermission('reports.view')
  @ApiOperation({ summary: 'Касса за день / смену: сверка реальных денег с системными' })
  async shiftCashReport(@CurrentContext() ctx: RequestContext, @Query() q: TimeQuery & { from?: string; to?: string }) {
    const p = await this.sales.period(ctx.branchId, q.from, q.to, { shiftIds: q.shiftIds });
    return this.shiftCash.report(ctx.branchId, p);
  }

  /// Смены филиала за период, новые сверху — для выбора «по сменам».
  @Get('shifts')
  @RequirePermission('reports.view')
  @ApiOperation({ summary: 'Смены за период (для отчётов по сменам)' })
  async shifts(@CurrentContext() ctx: RequestContext, @Query('from') from?: string, @Query('to') to?: string, @Query('limit') limit?: string) {
    return this.shiftCash.shiftList(ctx.branchId, await this.sales.period(ctx.branchId, from, to), limit ? Number(limit) : undefined);
  }

  /// Во сколько кончается рабочий день («05:00»; null — в полночь). Меняется в кабинете.
  @Get('settings')
  @RequirePermission('reports.view')
  async settings(@CurrentContext() ctx: RequestContext) {
    const b = await this.prisma.branch.findUnique({ where: { id: ctx.branchId }, select: { dayStartMinutes: true } });
    return { dayStart: dayStartLabel(b?.dayStartMinutes) };
  }

  @Get('sales')
  @RequirePermission('reports.view')
  @ApiOperation({ summary: 'Продажи за период (from/to — даты филиала, YYYY-MM-DD, обе включены)' })
  async salesReport(@CurrentContext() ctx: RequestContext, @Query() time: TimeQuery, @Query('from') from?: string, @Query('to') to?: string) {
    return this.sales.sales(ctx.branchId, await this.sales.period(ctx.branchId, from, to, time));
  }

  @Get('dishes')
  @RequirePermission('reports.view')
  @ApiOperation({ summary: 'Блюда за период, с ABC' })
  async dishes(@CurrentContext() ctx: RequestContext, @Query() time: TimeQuery, @Query('from') from?: string, @Query('to') to?: string) {
    return this.sales.dishes(ctx.branchId, await this.sales.period(ctx.branchId, from, to, time));
  }

  @Get('staff')
  @RequirePermission('reports.view')
  @ApiOperation({ summary: 'Официанты и кассиры за период' })
  async staff(@CurrentContext() ctx: RequestContext, @Query() time: TimeQuery, @Query('from') from?: string, @Query('to') to?: string) {
    return this.sales.staff(ctx.branchId, await this.sales.period(ctx.branchId, from, to, time));
  }

  @Get('cancellations')
  @RequirePermission('reports.view')
  @ApiOperation({ summary: 'Отмены заказов, снятые позиции, списания за счёт заведения' })
  async cancellations(@CurrentContext() ctx: RequestContext, @Query() time: TimeQuery, @Query('from') from?: string, @Query('to') to?: string) {
    return this.sales.cancellations(ctx.branchId, await this.sales.period(ctx.branchId, from, to, time));
  }

  /** «Журнал действий» — кто открыл, принял оплату, закрыл, отменил. */
  @Get('events')
  @RequirePermission('reports.view')
  @ApiOperation({ summary: 'Журнал действий (как в кабинете)' })
  async events(
    @CurrentContext() ctx: RequestContext,
    @Query() time: TimeQuery,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('userId') userId?: string,
    @Query('action') action?: string,
    @Query('orderNumber') orderNumber?: string,
    @Query('orderId') orderId?: string,
    @Query('limit') limit?: string,
  ) {
    const uuid = /^[0-9a-f-]{36}$/i;
    if ((userId && !uuid.test(userId)) || (orderId && !uuid.test(orderId))) throw new BadRequestException('Bad id');
    const n = orderNumber ? Number(orderNumber) : undefined;
    if (n !== undefined && (!Number.isInteger(n) || n < 1)) throw new BadRequestException('Bad order number');
    return this.sales.events(ctx.branchId, await this.sales.period(ctx.branchId, from, to, time), {
      userId,
      action: action?.slice(0, 64) || undefined,
      orderNumber: n,
      orderId,
      limit: limit ? Number(limit) || undefined : undefined,
    });
  }

  @Get('delivery')
  @RequirePermission('reports.view')
  @ApiOperation({ summary: 'Доставка: что гости заплатили за доставку и что из этого заработали курьеры' })
  async deliveryReport(@CurrentContext() ctx: RequestContext, @Query() time: TimeQuery, @Query('from') from?: string, @Query('to') to?: string) {
    return this.delivery.delivery(ctx.branchId, await this.sales.period(ctx.branchId, from, to, time));
  }

  /// «Отчёты → Долги»: заказы, закрытые на кассе в долг, и их погашения.
  @Get('debts')
  @RequirePermission('reports.view')
  @ApiOperation({ summary: 'Долги: status=open|closed|all (по умолчанию open), q — имя или телефон' })
  debts(@CurrentContext() ctx: RequestContext, @Query('status') status?: string, @Query('q') q?: string) {
    const s = status === 'closed' || status === 'all' ? status : 'open';
    return this.debtsReport.debts(ctx.branchId, s, q);
  }

  /// The cabinet's «Сводка».
  @Get('dashboard')
  @RequirePermission('reports.view')
  @ApiOperation({ summary: 'Сводка кабинета: range=today|7d|30d (по умолчанию 7d)' })
  dashboard(@CurrentContext() ctx: RequestContext, @Query('range') range?: string) {
    const r = range === 'today' || range === '30d' ? range : '7d';
    return this.dashboardReport.dashboard(ctx.branchId, r);
  }

  // ---------------------------------------------------------------- stock

  @Get('stock/balances')
  @RequirePermission('stock.view', 'stock.manage', 'menu.manage')
  @ApiOperation({ summary: 'Остатки по местам хранения' })
  async stockBalances(@CurrentContext() ctx: RequestContext) {
    return this.stock.balancesByPlace(ctx.branchId, await this.access.placesFor(ctx.userId, ctx.branchId));
  }

  /** Every movement in a period: what it was, what caused it, who was there. */
  @Get('stock/movements')
  @RequirePermission('stock.view', 'stock.manage', 'menu.manage')
  @ApiOperation({ summary: 'Движения склада за период' })
  async stockMovements(
    @CurrentContext() ctx: RequestContext,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('productId') productId?: string,
    @Query('storagePlaceId') storagePlaceId?: string,
    @Query('reason') reason?: string,
    @Query('take') take?: string,
    @Query('skip') skip?: string,
  ) {
    return this.stock.movements(
      ctx.branchId,
      {
        from: day(from),
        to: day(to),
        productId,
        storagePlaceId,
        reason: reason as never,
        take: take ? Number(take) : undefined,
        skip: skip ? Number(skip) : undefined,
      },
      await this.access.placesFor(ctx.userId, ctx.branchId),
    );
  }

  /** What was thrown away, by reason — the number a fridge gets fixed over. */
  @Get('stock/waste')
  @RequirePermission('stock.view', 'stock.manage', 'menu.manage')
  @ApiOperation({ summary: 'Списания по причинам' })
  async stockWaste(@CurrentContext() ctx: RequestContext, @Query('from') from?: string, @Query('to') to?: string) {
    return this.stock.waste(ctx.branchId, day(from), day(to), await this.access.placesFor(ctx.userId, ctx.branchId));
  }

  /** Opening, in, out and closing per product for a period (оборотная ведомость). */
  @Get('stock/turnover')
  @RequirePermission('stock.view', 'stock.manage', 'menu.manage')
  @ApiOperation({ summary: 'Оборотная ведомость' })
  async stockTurnover(@CurrentContext() ctx: RequestContext, @Query('from') from?: string, @Query('to') to?: string) {
    return this.stock.turnover(ctx.branchId, day(from), day(to), await this.access.placesFor(ctx.userId, ctx.branchId));
  }
}

/** A date from the query string, or nothing — never an Invalid Date, which
 * Prisma turns into a query that matches nothing without saying why. */
function day(raw?: string): Date | undefined {
  if (!raw) return undefined;
  const at = new Date(raw);
  return Number.isNaN(at.getTime()) ? undefined : at;
}

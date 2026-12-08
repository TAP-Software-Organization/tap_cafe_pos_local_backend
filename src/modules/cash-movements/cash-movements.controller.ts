import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '../../common/guards/auth.guard';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { CurrentContext } from '../../common/decorators/current-context.decorator';
import type { RequestContext } from '../../common/types/request-context';
import { CashMovementsService } from './cash-movements.service';
import {
  CashMovementQueryDto,
  CreateCashMovementDto,
  ReverseCashMovementDto,
} from './dto/cash-movement.dto';

/// Касса не за заказ («Бухгалтерия», фаза 2). Брать деньги из ящика может
/// только тот, у кого есть `accounting.till_cash`: владелец, бухгалтер,
/// администратор филиала и его помощник — не кассир (Rasul, 8 Dec 2026).
/// Право приезжает из облака вместе с ролями; пока его нет, отказ всем —
/// запасного пути для кассира нет намеренно.
@ApiTags('cash-movements')
@Controller('cash-movements')
@UseGuards(AuthGuard, PermissionGuard)
@ApiBearerAuth()
export class CashMovementsController {
  constructor(private readonly cash: CashMovementsService) {}

  @Get()
  @RequirePermission('accounting.till_cash', 'accounting.view')
  @ApiOperation({ summary: "Cash movements: the open shift's, a shift's, or a time window's" })
  list(@CurrentContext() ctx: RequestContext, @Query() query: CashMovementQueryDto) {
    return this.cash.list(ctx, query);
  }

  @Get('staff')
  @RequirePermission('accounting.till_cash')
  @ApiOperation({ summary: 'Staff of this branch, for a salary advance' })
  staff(@CurrentContext() ctx: RequestContext) {
    return this.cash.staff(ctx);
  }

  @Get('categories')
  @RequirePermission('accounting.till_cash')
  @ApiOperation({ summary: "Expense categories of the cloud's accounting, when they have reached the box" })
  categories(@CurrentContext() ctx: RequestContext) {
    return this.cash.categories(ctx);
  }

  @Post()
  @RequirePermission('accounting.till_cash')
  @ApiOperation({ summary: 'Take cash out of the drawer or put it in, in the open shift' })
  create(@CurrentContext() ctx: RequestContext, @Body() dto: CreateCashMovementDto) {
    return this.cash.create(ctx, dto);
  }

  @Post(':id/reverse')
  @RequirePermission('accounting.till_cash')
  @ApiOperation({ summary: 'Correct a movement: a reversing row in the open shift' })
  reverse(
    @CurrentContext() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReverseCashMovementDto,
  ) {
    return this.cash.reverse(ctx, id, dto);
  }
}

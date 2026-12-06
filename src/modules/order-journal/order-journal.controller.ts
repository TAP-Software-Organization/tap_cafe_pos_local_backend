import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '../../common/guards/auth.guard';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { CurrentContext } from '../../common/decorators/current-context.decorator';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import type { RequestContext } from '../../common/types/request-context';
import { OrderJournalQueryDto } from './dto/order-journal-query.dto';
import { OrderJournalService } from './order-journal.service';

@ApiTags('order-events')
@Controller('order-events')
@UseGuards(AuthGuard, PermissionGuard)
@ApiBearerAuth()
export class OrderJournalController {
  constructor(private readonly events: OrderJournalService) {}

  @Get()
  @RequirePermission('reports.view')
  @ApiOperation({
    summary: 'Журнал действий: кто принял оплату, кто закрыл, кто отменил',
    description: 'Новые сверху. Фильтры: период, сотрудник, действие (или его начало), № заказа.',
  })
  list(@CurrentContext() ctx: RequestContext, @Query() q: OrderJournalQueryDto) {
    return this.events.list(ctx, q);
  }
}

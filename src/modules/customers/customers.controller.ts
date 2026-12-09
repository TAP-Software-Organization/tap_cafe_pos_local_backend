import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '../../common/guards/auth.guard';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { CurrentContext } from '../../common/decorators/current-context.decorator';
import type { RequestContext } from '../../common/types/request-context';
import { CustomersService } from './customers.service';

/**
 * Гости филиала — для кассы, пока она набирает номер.
 *
 * Право то же, что на создание заказа: подсказка нужна ровно в тот момент,
 * когда кассир оформляет счёт, и отдельного права ради неё заводить незачем.
 */
@ApiTags('customers')
@Controller('customers')
@UseGuards(AuthGuard, PermissionGuard)
@ApiBearerAuth()
export class CustomersController {
  constructor(private readonly customers: CustomersService) {}

  @Get('lookup')
  @RequirePermission('orders.create')
  @ApiOperation({
    summary:
      'Кого филиал знает под этим номером: имя, последний адрес доставки и его координаты. Меньше трёх цифр — пустой список.',
  })
  lookup(@CurrentContext() ctx: RequestContext, @Query('phone') phone?: string) {
    return this.customers.lookup(ctx.branchId, phone ?? '');
  }
}

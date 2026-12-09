import { Body, Controller, Get, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '../../common/guards/auth.guard';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { CurrentContext } from '../../common/decorators/current-context.decorator';
import type { RequestContext } from '../../common/types/request-context';
import { CreateCustomerDto, UpdateCustomerDto } from './customers.dto';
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

  @Get()
  @RequirePermission('orders.view')
  @ApiOperation({
    summary:
      'Гости филиала: поиск по имени или номеру, страницами. Первыми идут те, кто оставил больше всего.',
  })
  list(
    @CurrentContext() ctx: RequestContext,
    @Query('q') q?: string,
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
  ) {
    return this.customers.list(ctx.branchId, {
      q,
      page: page ? Number(page) : undefined,
      pageSize: pageSize ? Number(pageSize) : undefined,
    });
  }

  @Post()
  @RequirePermission('orders.create')
  @ApiOperation({ summary: 'Завести гостя руками' })
  create(@CurrentContext() ctx: RequestContext, @Body() dto: CreateCustomerDto) {
    return this.customers.create(ctx.branchId, dto);
  }

  @Patch(':id')
  @RequirePermission('orders.create')
  @ApiOperation({ summary: 'Поправить гостя' })
  update(
    @CurrentContext() ctx: RequestContext,
    @Param('id') id: string,
    @Body() dto: UpdateCustomerDto,
  ) {
    return this.customers.update(ctx.branchId, id, dto);
  }
}

import { Body, Controller, Delete, Get, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '../../common/guards/auth.guard';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { CurrentContext } from '../../common/decorators/current-context.decorator';
import type { RequestContext } from '../../common/types/request-context';
import { CouriersService } from './couriers.service';
import { AssignCourierDto, CreateCourierDto, UpdateCourierDto } from './couriers.dto';

@ApiTags('couriers')
@Controller('couriers')
@UseGuards(AuthGuard, PermissionGuard)
@ApiBearerAuth()
export class CouriersController {
  constructor(private readonly couriers: CouriersService) {}

  @Get()
  @RequirePermission('delivery.assign')
  @ApiOperation({
    summary:
      "This branch's couriers — active only by default; ?includeInactive=true returns the full roster (deactivated ones can then be switched back on via PATCH).",
  })
  list(@CurrentContext() ctx: RequestContext, @Query('includeInactive') includeInactive?: string) {
    return this.couriers.list(ctx, includeInactive === 'true');
  }

  @Post()
  @RequirePermission('delivery.assign')
  @ApiOperation({
    summary:
      'Create a courier (login + profile). Syncs to the remote so they can sign in to the courier app.',
  })
  create(@CurrentContext() ctx: RequestContext, @Body() dto: CreateCourierDto) {
    return this.couriers.create(ctx, dto);
  }

  @Patch(':id')
  @RequirePermission('delivery.assign')
  @ApiOperation({ summary: 'Edit a courier (name/vehicle/active/password)' })
  update(
    @CurrentContext() ctx: RequestContext,
    @Param('id') id: string,
    @Body() dto: UpdateCourierDto,
  ) {
    return this.couriers.update(ctx, id, dto);
  }

  @Delete(':id')
  @RequirePermission('delivery.assign')
  @ApiOperation({ summary: 'Deactivate a courier' })
  remove(@CurrentContext() ctx: RequestContext, @Param('id') id: string) {
    return this.couriers.remove(ctx, id);
  }

  @Post('assign')
  @RequirePermission('delivery.assign')
  @ApiOperation({
    summary:
      'Attach a courier to a delivery order (directed). Syncs to the remote, which notifies the courier to accept/reject. Re-call with another courier to reassign.',
  })
  assign(@CurrentContext() ctx: RequestContext, @Body() dto: AssignCourierDto) {
    return this.couriers.assign(ctx, dto.orderId, dto.courierId);
  }

  @Post('unassign/:orderId')
  @RequirePermission('delivery.assign')
  @ApiOperation({ summary: 'Detach the courier from a delivery order' })
  unassign(@CurrentContext() ctx: RequestContext, @Param('orderId') orderId: string) {
    return this.couriers.unassign(ctx, orderId);
  }

  @Get('order/:orderId')
  @RequirePermission('orders.view')
  @ApiOperation({ summary: 'The delivery + courier state for one order (POS delivery view)' })
  forOrder(@CurrentContext() ctx: RequestContext, @Param('orderId') orderId: string) {
    return this.couriers.forOrder(ctx, orderId);
  }
}

import { Body, Controller, Get, Param, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '../../common/guards/auth.guard';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { CurrentContext } from '../../common/decorators/current-context.decorator';
import type { RequestContext } from '../../common/types/request-context';
import { CouriersService } from './couriers.service';
import { AssignCourierDto } from './couriers.dto';

@ApiTags('couriers')
@Controller('couriers')
@UseGuards(AuthGuard, PermissionGuard)
@ApiBearerAuth()
export class CouriersController {
  constructor(private readonly couriers: CouriersService) {}

  @Get()
  @RequirePermission('delivery.assign')
  @ApiOperation({ summary: "This branch's active couriers, for the assignment picker" })
  list(@CurrentContext() ctx: RequestContext) {
    return this.couriers.list(ctx);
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

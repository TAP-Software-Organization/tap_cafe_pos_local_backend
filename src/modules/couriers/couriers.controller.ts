import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '../../common/guards/auth.guard';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { CurrentContext } from '../../common/decorators/current-context.decorator';
import type { RequestContext } from '../../common/types/request-context';
import { CouriersService } from './couriers.service';
import { CreateCourierDto } from './dto/create-courier.dto';
import { UpdateCourierDto } from './dto/update-courier.dto';
import { AssignCourierDto } from './dto/assign-courier.dto';
import { DeliveryStatusDto } from './dto/delivery-status.dto';
import { DeliveryQueryDto } from './dto/delivery-query.dto';

@ApiTags('couriers')
@Controller()
@UseGuards(AuthGuard, PermissionGuard)
@ApiBearerAuth()
export class CouriersController {
  constructor(private readonly couriers: CouriersService) {}

  // Couriers

  @Get('couriers')
  @RequirePermission('delivery.assign')
  @ApiQuery({ name: 'includeInactive', required: false, type: Boolean })
  @ApiOperation({ summary: 'List couriers at this branch, with how many runs each is on' })
  list(
    @CurrentContext() ctx: RequestContext,
    @Query('includeInactive') includeInactive?: string,
  ) {
    return this.couriers.list(ctx, includeInactive === 'true');
  }

  @Post('couriers')
  @RequirePermission('iam.manage_users')
  @ApiOperation({ summary: 'Take a courier on — reuses the account on that phone, or makes one' })
  create(@CurrentContext() ctx: RequestContext, @Body() dto: CreateCourierDto) {
    return this.couriers.create(ctx, dto);
  }

  @Patch('couriers/:id')
  @RequirePermission('iam.manage_users')
  @ApiOperation({ summary: 'Change the vehicle, the name, or whether the courier is taking runs' })
  update(
    @CurrentContext() ctx: RequestContext,
    @Param('id') id: string,
    @Body() dto: UpdateCourierDto,
  ) {
    return this.couriers.update(ctx, id, dto);
  }

  @Delete('couriers/:id')
  @RequirePermission('iam.manage_users')
  @ApiOperation({ summary: 'Let a courier go. The account itself stays.' })
  remove(@CurrentContext() ctx: RequestContext, @Param('id') id: string) {
    return this.couriers.remove(ctx, id);
  }

  // Deliveries

  @Get('deliveries')
  @RequirePermission('delivery.assign')
  @ApiOperation({ summary: 'List delivery runs' })
  listDeliveries(@CurrentContext() ctx: RequestContext, @Query() query: DeliveryQueryDto) {
    return this.couriers.listDeliveries(ctx, query);
  }

  @Get('deliveries/unassigned')
  @RequirePermission('delivery.assign')
  @ApiOperation({ summary: 'Delivery orders waiting for someone to carry them' })
  listUnassigned(@CurrentContext() ctx: RequestContext) {
    return this.couriers.listUnassigned(ctx);
  }

  @Post('deliveries/assign')
  @RequirePermission('delivery.assign')
  @ApiOperation({ summary: 'Hand a delivery order to a courier' })
  assign(@CurrentContext() ctx: RequestContext, @Body() dto: AssignCourierDto) {
    return this.couriers.assign(ctx, dto);
  }

  @Patch('deliveries/:id/status')
  @RequirePermission('delivery.update_status')
  @ApiOperation({ summary: 'Move a run along: picked up, delivered, or failed' })
  setStatus(
    @CurrentContext() ctx: RequestContext,
    @Param('id') id: string,
    @Body() dto: DeliveryStatusDto,
  ) {
    return this.couriers.setStatus(ctx, id, dto);
  }
}

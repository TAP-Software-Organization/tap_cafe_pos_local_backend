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
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '../../common/guards/auth.guard';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { CurrentContext } from '../../common/decorators/current-context.decorator';
import type { RequestContext } from '../../common/types/request-context';
import { OrdersService } from './orders.service';
import { CreateOrderDto } from './dto/create-order.dto';
import { AddItemDto } from './dto/add-item.dto';
import { UpdateItemDto } from './dto/update-item.dto';
import { CancelOrderDto } from './dto/cancel-order.dto';
import { OrderQueryDto } from './dto/order-query.dto';
import { PendingOrderQueryDto } from './dto/pending-order-query.dto';

@ApiTags('orders')
@Controller('orders')
@UseGuards(AuthGuard, PermissionGuard)
@ApiBearerAuth()
export class OrdersController {
  constructor(private readonly ordersService: OrdersService) {}

  @Get()
  @RequirePermission('orders.view')
  @ApiOperation({ summary: 'List orders for this branch' })
  listOrders(@CurrentContext() ctx: RequestContext, @Query() query: OrderQueryDto) {
    return this.ordersService.listOrders(ctx, query);
  }

  @Get('pending')
  @RequirePermission('orders.view')
  @ApiOperation({
    summary:
      'List PENDING tablet orders — waiters only see tables they are assigned to; other roles see the whole branch. Optional tableId narrows to one table.',
  })
  listPendingOrders(
    @CurrentContext() ctx: RequestContext,
    @Query() query: PendingOrderQueryDto,
  ) {
    return this.ordersService.listPendingOrders(ctx, query);
  }

  @Get(':id')
  @RequirePermission('orders.view')
  @ApiOperation({ summary: 'Get one order with its items' })
  getOrder(@CurrentContext() ctx: RequestContext, @Param('id') id: string) {
    return this.ordersService.getOrder(ctx, id);
  }

  @Post()
  @RequirePermission('orders.create')
  @ApiOperation({ summary: 'Open a new DRAFT order — requires an open shift' })
  createOrder(@CurrentContext() ctx: RequestContext, @Body() dto: CreateOrderDto) {
    return this.ordersService.createOrder(ctx, dto);
  }

  @Post(':id/items')
  @RequirePermission('orders.create')
  @ApiOperation({ summary: 'Add a dish or combo to an order (PENDING/DRAFT/OPEN only)' })
  addItem(
    @CurrentContext() ctx: RequestContext,
    @Param('id') id: string,
    @Body() dto: AddItemDto,
  ) {
    return this.ordersService.addItem(ctx, id, dto);
  }

  @Patch(':id/items/:itemId')
  @RequirePermission('orders.create')
  @ApiOperation({
    summary: "Change an item's quantity, note, extras (DISH), or combo slot picks (COMBO)",
  })
  updateItem(
    @CurrentContext() ctx: RequestContext,
    @Param('id') id: string,
    @Param('itemId') itemId: string,
    @Body() dto: UpdateItemDto,
  ) {
    return this.ordersService.updateItem(ctx, id, itemId, dto);
  }

  @Delete(':id/items/:itemId')
  @RequirePermission('orders.create')
  @ApiOperation({ summary: 'Remove an item from an order' })
  removeItem(
    @CurrentContext() ctx: RequestContext,
    @Param('id') id: string,
    @Param('itemId') itemId: string,
  ) {
    return this.ordersService.removeItem(ctx, id, itemId);
  }

  @Post(':id/send-to-kitchen')
  @RequirePermission('orders.create')
  @ApiOperation({ summary: 'Lock the order and notify the kitchen' })
  sendToKitchen(@CurrentContext() ctx: RequestContext, @Param('id') id: string) {
    return this.ordersService.sendToKitchen(ctx, id);
  }

  @Post(':id/accept')
  @RequirePermission('orders.create')
  @ApiOperation({ summary: 'Claim a PENDING order submitted from the table tablet — moves it to OPEN' })
  acceptOrder(@CurrentContext() ctx: RequestContext, @Param('id') id: string) {
    return this.ordersService.acceptOrder(ctx, id);
  }

  @Post(':id/cancel')
  @RequirePermission('orders.cancel')
  @ApiOperation({ summary: 'Cancel an order (any point before PAID)' })
  cancelOrder(
    @CurrentContext() ctx: RequestContext,
    @Param('id') id: string,
    @Body() dto: CancelOrderDto,
  ) {
    return this.ordersService.cancelOrder(ctx, id, dto);
  }
}

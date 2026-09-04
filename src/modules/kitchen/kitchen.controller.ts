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
import { KitchenService } from './kitchen.service';
import { CreateStationDto } from './dto/create-station.dto';
import { UpdateStationDto } from './dto/update-station.dto';
import { UpdateItemStatusDto } from './dto/update-item-status.dto';
import { KitchenOrderQueryDto } from './dto/kitchen-order-query.dto';

@ApiTags('kitchen')
@Controller('kitchen')
@UseGuards(AuthGuard, PermissionGuard)
@ApiBearerAuth()
export class KitchenController {
  constructor(private readonly kitchenService: KitchenService) {}

  @Get('stations')
  @RequirePermission('menu.view')
  @ApiOperation({ summary: 'List kitchen stations' })
  listStations(@CurrentContext() ctx: RequestContext) {
    return this.kitchenService.listStations(ctx);
  }

  @Post('stations')
  @RequirePermission('menu.manage')
  @ApiOperation({ summary: 'Create a kitchen station' })
  createStation(@CurrentContext() ctx: RequestContext, @Body() dto: CreateStationDto) {
    return this.kitchenService.createStation(ctx, dto);
  }

  @Patch('stations/:id')
  @RequirePermission('menu.manage')
  @ApiOperation({ summary: 'Update a kitchen station' })
  updateStation(
    @CurrentContext() ctx: RequestContext,
    @Param('id') id: string,
    @Body() dto: UpdateStationDto,
  ) {
    return this.kitchenService.updateStation(ctx, id, dto);
  }

  @Post('stations/:id/test')
  @RequirePermission('menu.manage')
  @ApiOperation({ summary: "Ask a station's printer how it is — paper, cover, errors" })
  testStation(@CurrentContext() ctx: RequestContext, @Param('id') id: string) {
    return this.kitchenService.testStation(ctx, id);
  }

  @Delete('stations/:id')
  @RequirePermission('menu.manage')
  @ApiOperation({ summary: 'Delete a kitchen station' })
  deleteStation(@CurrentContext() ctx: RequestContext, @Param('id') id: string) {
    return this.kitchenService.deleteStation(ctx, id);
  }

  @Get('orders')
  @RequirePermission('kitchen.view')
  @ApiOperation({ summary: 'Live KDS queue — orders sent to kitchen, cooking, or ready' })
  listKitchenOrders(@CurrentContext() ctx: RequestContext, @Query() query: KitchenOrderQueryDto) {
    return this.kitchenService.listKitchenOrders(ctx, query);
  }

  @Patch('items/:id/status')
  @RequirePermission('kitchen.update_status')
  @ApiOperation({ summary: 'Update one item\'s cook status — rolls up into the order\'s status' })
  updateItemStatus(
    @CurrentContext() ctx: RequestContext,
    @Param('id') id: string,
    @Body() dto: UpdateItemStatusDto,
  ) {
    return this.kitchenService.updateItemStatus(ctx, id, dto.status);
  }
}

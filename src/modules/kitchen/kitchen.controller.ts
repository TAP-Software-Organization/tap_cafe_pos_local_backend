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
import { PrinterTestDto } from './dto/printer-test.dto';
import { UpdateItemStatusDto } from './dto/update-item-status.dto';
import { KitchenOrderQueryDto } from './dto/kitchen-order-query.dto';
import { KitchenQueueQueryDto } from './dto/kitchen-queue-query.dto';
import { KitchenDoneQueryDto } from './dto/kitchen-done-query.dto';
import { DishAvailabilityDto } from './dto/dish-availability.dto';
import { RejectItemDto } from './dto/reject-item.dto';

@ApiTags('kitchen')
@Controller('kitchen')
@UseGuards(AuthGuard, PermissionGuard)
@ApiBearerAuth()
export class KitchenController {
  constructor(private readonly kitchenService: KitchenService) {}

  @Get('stations')
  // A kitchen screen reads this too, to know which station it is standing at.
  @RequirePermission('menu.view', 'kitchen.view')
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
  @ApiOperation({
    summary:
      "Ask a station's printer how it is — paper, cover, errors. " +
      'With { print: true } also print a test page at the station paper width',
  })
  testStation(
    @CurrentContext() ctx: RequestContext,
    @Param('id') id: string,
    @Body() dto: PrinterTestDto,
  ) {
    return this.kitchenService.testStation(ctx, id, dto?.print === true);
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

  @Get('queue')
  @RequirePermission('kitchen.view')
  @ApiOperation({
    summary: "One screen's queue — this station's share of everything sent to the kitchen",
  })
  queue(@CurrentContext() ctx: RequestContext, @Query() query: KitchenQueueQueryDto) {
    return this.kitchenService.queue(ctx, query);
  }

  @Get('done')
  @RequirePermission('kitchen.view')
  @ApiOperation({
    summary: "What this station finished and the floor carried away",
    description:
      'The same tickets the queue draws, read back from the other end. ' +
      '"Finished" means handed over, not paid for — a takeaway is paid ' +
      'while it is still cooking. Newest first, this shift only.',
  })
  done(@CurrentContext() ctx: RequestContext, @Query() query: KitchenDoneQueryDto) {
    return this.kitchenService.done(ctx, query);
  }

  @Patch('dishes/:id/availability')
  @RequirePermission('kitchen.update_status')
  @ApiOperation({
    summary: 'The kitchen has run out of this dish — stop selling it',
    description:
      'Writes the same flag the till\'s menu switch writes, and tells every ' +
      'screen in the cafe at once. The till can put it back.',
  })
  setDishAvailability(
    @CurrentContext() ctx: RequestContext,
    @Param('id') id: string,
    @Body() dto: DishAvailabilityDto,
  ) {
    return this.kitchenService.setDishAvailability(ctx, id, dto.available);
  }

  @Post('items/:id/reject')
  @RequirePermission('kitchen.update_status')
  @ApiOperation({
    summary: 'The kitchen cannot make this line — asks the cashier to settle it',
  })
  rejectItem(
    @CurrentContext() ctx: RequestContext,
    @Param('id') id: string,
    @Body() dto: RejectItemDto,
  ) {
    return this.kitchenService.rejectItem(ctx, id, dto);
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

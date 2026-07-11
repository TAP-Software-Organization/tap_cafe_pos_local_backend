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
import { TablesService } from './tables.service';
import { CreateHallDto } from './dto/create-hall.dto';
import { UpdateHallDto } from './dto/update-hall.dto';
import { CreateTableDto } from './dto/create-table.dto';
import { UpdateTableDto } from './dto/update-table.dto';
import { TableQueryDto } from './dto/table-query.dto';
import { AssignWaiterDto } from './dto/assign-waiter.dto';
import { ResolveTableCallDto } from './dto/resolve-table-call.dto';
import { TableCallQueryDto } from './dto/table-call-query.dto';

@ApiTags('tables')
@Controller('tables')
@UseGuards(AuthGuard, PermissionGuard)
@ApiBearerAuth()
export class TablesController {
  constructor(private readonly tablesService: TablesService) {}

  // Halls

  @Get('halls')
  @RequirePermission('tables.view')
  @ApiOperation({ summary: 'List halls' })
  listHalls(@CurrentContext() ctx: RequestContext) {
    return this.tablesService.listHalls(ctx);
  }

  @Post('halls')
  @RequirePermission('tables.manage')
  @ApiOperation({ summary: 'Create a hall' })
  createHall(@CurrentContext() ctx: RequestContext, @Body() dto: CreateHallDto) {
    return this.tablesService.createHall(ctx, dto);
  }

  @Patch('halls/:id')
  @RequirePermission('tables.manage')
  @ApiOperation({ summary: 'Update a hall' })
  updateHall(
    @CurrentContext() ctx: RequestContext,
    @Param('id') id: string,
    @Body() dto: UpdateHallDto,
  ) {
    return this.tablesService.updateHall(ctx, id, dto);
  }

  @Delete('halls/:id')
  @RequirePermission('tables.manage')
  @ApiOperation({ summary: 'Delete a hall' })
  deleteHall(@CurrentContext() ctx: RequestContext, @Param('id') id: string) {
    return this.tablesService.deleteHall(ctx, id);
  }

  // Tables

  @Get('tables')
  @RequirePermission('tables.view')
  @ApiOperation({ summary: 'List tables, with their currently assigned waiters' })
  listTables(@CurrentContext() ctx: RequestContext, @Query() query: TableQueryDto) {
    return this.tablesService.listTables(ctx, query);
  }

  @Post('tables')
  @RequirePermission('tables.manage')
  @ApiOperation({ summary: 'Create a table' })
  createTable(@CurrentContext() ctx: RequestContext, @Body() dto: CreateTableDto) {
    return this.tablesService.createTable(ctx, dto);
  }

  @Patch('tables/:id')
  @RequirePermission('tables.manage')
  @ApiOperation({ summary: 'Update a table' })
  updateTable(
    @CurrentContext() ctx: RequestContext,
    @Param('id') id: string,
    @Body() dto: UpdateTableDto,
  ) {
    return this.tablesService.updateTable(ctx, id, dto);
  }

  @Delete('tables/:id')
  @RequirePermission('tables.manage')
  @ApiOperation({ summary: 'Delete a table' })
  deleteTable(@CurrentContext() ctx: RequestContext, @Param('id') id: string) {
    return this.tablesService.deleteTable(ctx, id);
  }

  // Waiter assignment

  @Post('tables/:id/waiters')
  @RequirePermission('tables.manage')
  @ApiOperation({ summary: 'Assign a waiter to a table (target must hold a WAITER role at this branch)' })
  assignWaiter(
    @CurrentContext() ctx: RequestContext,
    @Param('id') tableId: string,
    @Body() dto: AssignWaiterDto,
  ) {
    return this.tablesService.assignWaiter(ctx, tableId, dto.waiterId);
  }

  @Delete('tables/:id/waiters/:waiterId')
  @RequirePermission('tables.manage')
  @ApiOperation({ summary: 'Unassign a waiter from a table' })
  unassignWaiter(
    @CurrentContext() ctx: RequestContext,
    @Param('id') tableId: string,
    @Param('waiterId') waiterId: string,
  ) {
    return this.tablesService.unassignWaiter(ctx, tableId, waiterId);
  }

  // Table calls

  @Patch('calls/:id')
  @RequirePermission('tables.view')
  @ApiOperation({ summary: 'Acknowledge or resolve a table call' })
  resolveTableCall(
    @CurrentContext() ctx: RequestContext,
    @Param('id') id: string,
    @Body() dto: ResolveTableCallDto,
  ) {
    return this.tablesService.resolveTableCall(ctx, id, dto.status);
  }

  @Get('calls')
  @RequirePermission('tables.view')
  @ApiOperation({ summary: 'List table calls, filterable by status and waiter' })
  listTableCalls(@CurrentContext() ctx: RequestContext, @Query() query: TableCallQueryDto) {
    return this.tablesService.listTableCalls(ctx, query);
  }

  // Floor plan

  @Get('floor-plan')
  @RequirePermission('tables.view')
  @ApiOperation({ summary: 'Active halls + tables (with assigned waiters)' })
  getFloorPlan(@CurrentContext() ctx: RequestContext) {
    return this.tablesService.getFloorPlan(ctx);
  }
}

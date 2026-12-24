import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Put,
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
import { ReorderDto } from './dto/reorder.dto';
import { UpdateTableDto } from './dto/update-table.dto';
import { TableQueryDto } from './dto/table-query.dto';
import { AssignWaiterDto } from './dto/assign-waiter.dto';
import { AssignTablesDto } from './dto/assign-tables.dto';
import { TableCallQueryDto } from './dto/table-call-query.dto';
import { SetTableStatusDto } from './dto/set-table-status.dto';
import { JoinTablesDto, SplitTablesDto } from './dto/join-tables.dto';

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
  @ApiOperation({ summary: 'Delete a hall and its tables (kept in the database for old orders)' })
  deleteHall(@CurrentContext() ctx: RequestContext, @Param('id') id: string) {
    return this.tablesService.deleteHall(ctx, id);
  }

  @Put('halls/order')
  @RequirePermission('tables.manage')
  @ApiOperation({
    summary: 'Set the order of halls',
    description: 'Body ids[]: halls in the wanted order. Halls not named stay after them.',
  })
  reorderHalls(@CurrentContext() ctx: RequestContext, @Body() dto: ReorderDto) {
    return this.tablesService.reorderHalls(ctx, dto.ids);
  }

  @Put('halls/:id/tables/order')
  @RequirePermission('tables.manage')
  @ApiOperation({
    summary: 'Set the order of tables inside a hall',
    description: 'Body ids[]: tables of this hall in the wanted order. Tables not named stay after them.',
  })
  reorderTables(
    @CurrentContext() ctx: RequestContext,
    @Param('id') hallId: string,
    @Body() dto: ReorderDto,
  ) {
    return this.tablesService.reorderTables(ctx, hallId, dto.ids);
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
  @ApiOperation({ summary: 'Delete a table (kept in the database for old orders)' })
  deleteTable(@CurrentContext() ctx: RequestContext, @Param('id') id: string) {
    return this.tablesService.deleteTable(ctx, id);
  }

  @Patch('tables/:id/status')
  @RequirePermission('tables.set_status')
  @ApiOperation({
    summary: 'Set table floor status (FREE / OCCUPIED / RESERVED)',
    description:
      'Waiters may only change tables they are assigned to. Cashiers and branch admins may change any table.',
  })
  setTableStatus(
    @CurrentContext() ctx: RequestContext,
    @Param('id') id: string,
    @Body() dto: SetTableStatusDto,
  ) {
    return this.tablesService.setTableStatus(ctx, id, dto);
  }

  // Waiter assignment

  @Post('tables/:id/waiters')
  @RequirePermission('tables.manage')
  @ApiOperation({
    summary: 'Replace waiters assigned to a table',
    description:
      'Replace-all: body waiterIds[] (or waiterId). Empty waiterIds clears all waiters on this table.',
  })
  assignWaiters(
    @CurrentContext() ctx: RequestContext,
    @Param('id') tableId: string,
    @Body() dto: AssignWaiterDto,
  ) {
    if (dto.waiterIds === undefined && dto.waiterId === undefined) {
      throw new BadRequestException('Provide waiterIds or waiterId');
    }
    const waiterIds = dto.waiterIds ?? [dto.waiterId!];
    return this.tablesService.assignWaiters(ctx, tableId, waiterIds);
  }

  @Post('waiters/:waiterId/tables')
  @RequirePermission('tables.manage')
  @ApiOperation({
    summary: 'Replace tables assigned to a waiter',
    description:
      'Replace-all: body tableIds[]. Empty array clears all table assignments for this waiter.',
  })
  assignTablesToWaiter(
    @CurrentContext() ctx: RequestContext,
    @Param('waiterId') waiterId: string,
    @Body() dto: AssignTablesDto,
  ) {
    return this.tablesService.assignTablesToWaiter(ctx, waiterId, dto.tableIds);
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
  @ApiOperation({ summary: 'Resolve a table call (marks it RESOLVED and notifies assigned waiters)' })
  resolveTableCall(@CurrentContext() ctx: RequestContext, @Param('id') id: string) {
    return this.tablesService.resolveTableCall(ctx, id);
  }

  @Get('calls')
  @RequirePermission('tables.view')
  @ApiOperation({ summary: 'List table calls, filterable by status and waiter' })
  listTableCalls(@CurrentContext() ctx: RequestContext, @Query() query: TableCallQueryDto) {
    return this.tablesService.listTableCalls(ctx, query);
  }

  // Joining tables

  @Post('tables/:id/join')
  @RequirePermission('tables.set_status')
  @ApiOperation({
    summary: 'Push tables together for one party — one bill across all of them',
  })
  joinTables(
    @CurrentContext() ctx: RequestContext,
    @Param('id') id: string,
    @Body() dto: JoinTablesDto,
  ) {
    return this.tablesService.joinTables(ctx, id, dto);
  }

  @Post('tables/:id/split')
  @RequirePermission('tables.set_status')
  @ApiOperation({ summary: 'Take the party apart — all of it, or the tables named' })
  splitTables(
    @CurrentContext() ctx: RequestContext,
    @Param('id') id: string,
    @Body() dto: SplitTablesDto,
  ) {
    return this.tablesService.splitTables(ctx, id, dto);
  }

  // Floor plan

  @Get('floor-plan')
  @RequirePermission('tables.view')
  @ApiOperation({ summary: 'Active halls + tables (with assigned waiters)' })
  getFloorPlan(@CurrentContext() ctx: RequestContext) {
    return this.tablesService.getFloorPlan(ctx);
  }
}

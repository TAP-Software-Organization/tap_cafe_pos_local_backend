import { Body, Controller, Get, Param, Post } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { PrismaService } from '../../common/prisma/prisma.service';
import { RequestContext } from '../../common/types/request-context';
import { MenuService } from '../menu/menu.service';
import { TablesService } from '../tables/tables.service';
import { OrdersService } from '../orders/orders.service';
import { PublicCreateOrderDto } from '../orders/dto/public-create-order.dto';

/// Everything here has zero guards — this is the surface the unauthenticated
/// table tablet talks to. A local install serves exactly one branch, so
/// reads resolve it directly instead of taking a branchId from the client
/// (which can't be trusted from an anonymous caller anyway). Writes
/// (order creation) derive branchId from tableId's own hall instead, same
/// rule as the existing call-waiter route in public-tables.controller.ts.
@ApiTags('public')
@Controller('public')
export class PublicController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly menuService: MenuService,
    private readonly tablesService: TablesService,
    private readonly ordersService: OrdersService,
  ) {}

  @Get('menu/catalog')
  @ApiOperation({ summary: 'Active catalog — categories, dishes, extras, combos' })
  async getCatalog() {
    return this.menuService.getCatalog(await this.localBranchCtx());
  }

  @Get('menu/items/:id')
  @ApiOperation({
    summary: 'One active menu item by id — dish or combo',
    description:
      'Looks up a dish first, then a combo. Response includes itemType so the client ' +
      'does not need separate endpoints. Inactive/deleted items return 404.',
  })
  async getMenuItem(@Param('id') id: string) {
    return this.menuService.getPublicMenuItem(await this.localBranchCtx(), id);
  }

  @Get('halls')
  @ApiOperation({ summary: 'Halls at this branch' })
  async listHalls() {
    return this.tablesService.listHalls(await this.localBranchCtx());
  }

  @Get('tables')
  @ApiOperation({ summary: 'Tables at this branch' })
  async listTables() {
    return this.tablesService.listTables(await this.localBranchCtx(), {});
  }

  @Get('floor-plan')
  @ApiOperation({ summary: 'Halls + tables in one call' })
  async getFloorPlan() {
    return this.tablesService.getFloorPlan(await this.localBranchCtx());
  }

  @Post('orders')
  @ApiOperation({
    summary: 'Customer submits an order from the table tablet',
    description:
      'Lands as PENDING with no createdBy (there is no logged-in user) until a waiter in the ' +
      'authenticated app calls POST /orders/{id}/accept — at that point it behaves like any ' +
      'other order. Assigned waiters, cashiers, and branch admins get a real-time NEW_ORDER_PENDING push, same channel as ' +
      'call-waiter.',
  })
  createOrder(@Body() dto: PublicCreateOrderDto) {
    return this.ordersService.createPublicOrder(dto);
  }

  /// Only the read endpoints above use this — order creation derives its
  /// branch from tableId instead, see class doc.
  private async localBranchCtx(): Promise<RequestContext> {
    const branch = await this.prisma.branch.findFirstOrThrow();
    return { userId: '', tenantId: branch.tenantId, branchId: branch.id, roleId: '' };
  }
}

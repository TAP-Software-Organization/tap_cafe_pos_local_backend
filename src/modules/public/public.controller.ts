import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Query,
  ServiceUnavailableException,
} from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import * as fs from 'fs';
import * as path from 'path';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { PrismaService } from '../../common/prisma/prisma.service';
import { RequestContext } from '../../common/types/request-context';
import { MenuService } from '../menu/menu.service';
import { TablesService } from '../tables/tables.service';
import { OrdersService } from '../orders/orders.service';
import { PublicCreateOrderDto } from '../orders/dto/public-create-order.dto';
import { PublicQuoteDto } from '../orders/dto/public-quote.dto';
import { MenuPasswordDto } from './dto/menu-password.dto';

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

  /// The gate in front of the controls a guest must not reach — changing the
  /// tablet's table, above all. One password for every menu in the branch,
  /// set in the console.
  ///
  /// Checked here rather than on the tablet because the only way a tablet
  /// could check it is to hold it, and that tablet is handed to guests.
  /// Answers yes or no and nothing else: no hash, no hint, no difference in
  /// shape between a wrong password and an unset one — except the plain fact
  /// that none is set, which a waiter standing there does need to be told.
  @Post('menu/unlock')
  @ApiOperation({ summary: 'Check the menu password a waiter typed' })
  async unlockMenu(@Body() dto: MenuPasswordDto) {
    const ctx = await this.localBranchCtx();
    const branch = await this.prisma.branch.findUniqueOrThrow({
      where: { id: ctx.branchId },
      select: { menuPasswordHash: true },
    });
    if (!branch.menuPasswordHash) {
      return { ok: false, reason: 'NOT_SET' as const };
    }
    const ok = await bcrypt.compare(dto.password, branch.menuPasswordHash);
    return { ok, reason: ok ? null : ('WRONG' as const) };
  }

  @Get('tables/:tableId/order')
  @ApiOperation({
    summary: "What the guests at this table have ordered — no auth",
    description:
      'The dishes with their quantities and what the kitchen has done with each, the money, and ' +
      'the order number. Deliberately narrow: no staff names and no internal ids, because a ' +
      'tablet sitting on a table can be picked up by anyone in the room.',
  })
  tableOrder(
    @Param('tableId') tableId: string,
    @Query('lang') lang?: string,
  ) {
    return this.ordersService.getPublicOrderForTable(tableId, lang ?? 'en');
  }

  @Post('orders/quote')
  @ApiOperation({
    summary: "Price a guest tablet's basket without creating anything",
    description:
      'The tablet adds its own lines up to show the guest a figure, and cannot work out a ' +
      'buy-x-get-y or an order-level discount at all. This answers with what the order would ' +
      'actually come to, the promotions by name, and the ones it is close to.',
  })
  quoteOrder(@Body() dto: PublicQuoteDto) {
    return this.ordersService.quotePublic(dto);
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
  ///
  /// `findFirst` with no order was fine while a database held one branch and
  /// silently wrong once it held more: Postgres is free to return any row, so
  /// the tablet could be served the catalog of a branch that has none while
  /// the till, working from its token, saw a full menu. Name the branch
  /// instead, and say so plainly when there is nothing to name.
  private async localBranchCtx(): Promise<RequestContext> {
    // A box provisioned through the app keeps its branch in sync-config.json,
    // which overrides env — the same precedence the sync client and auth use.
    // Without this, provisioning to a new branch would leave the public menu
    // pointed at whatever branch shipped in env.
    const configured =
      this.provisionedBranchId() ?? process.env.LOCAL_BRANCH_ID ?? process.env.SYNC_BRANCH_ID;

    if (configured) {
      const branch = await this.prisma.branch.findUnique({ where: { id: configured } });
      if (!branch) {
        throw new ServiceUnavailableException(
          `LOCAL_BRANCH_ID ${configured} is not a branch in this database`,
        );
      }
      return { userId: '', tenantId: branch.tenantId, branchId: branch.id, roleId: '' };
    }

    // Unset is the normal case for a single-branch till: there is only one
    // answer, so take it. Two would be a guess, and a wrong guess here looks
    // like an empty menu rather than an error.
    const branches = await this.prisma.branch.findMany({ take: 2, orderBy: { id: 'asc' } });
    if (branches.length === 0) {
      throw new ServiceUnavailableException('This install has no branch yet');
    }
    if (branches.length > 1) {
      throw new ServiceUnavailableException(
        'This database holds several branches — set LOCAL_BRANCH_ID to the one this install serves',
      );
    }
    const [branch] = branches;
    return { userId: '', tenantId: branch.tenantId, branchId: branch.id, roleId: '' };
  }

  /// The branch a box was provisioned for through the app (sync-config.json),
  /// or null if it runs on env alone. Same source the sync client and
  /// AuthService use, so all three agree on which branch this install serves.
  private provisionedBranchId(): string | null {
    try {
      const p = process.env.SYNC_CONFIG_PATH || path.join(process.cwd(), 'sync-config.json');
      const c = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (c.branchId) return String(c.branchId);
    } catch {
      // no provisioned config
    }
    return null;
  }
}

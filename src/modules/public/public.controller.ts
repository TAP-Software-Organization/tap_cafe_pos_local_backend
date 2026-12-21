import {
  Body,
  Controller,
  Get,
  Headers,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { LocalBranchService } from '../../common/local-branch/local-branch.service';
import { PrismaService } from '../../common/prisma/prisma.service';
import { MenuService } from '../menu/menu.service';
import { TablesService } from '../tables/tables.service';
import { OrdersService } from '../orders/orders.service';
import { PublicCreateOrderDto } from '../orders/dto/public-create-order.dto';
import { PublicQuoteDto } from '../orders/dto/public-quote.dto';
import { MenuPasswordDto } from './dto/menu-password.dto';
import { LicenceService } from '../licence/licence.service';
import { isStaffClient, STAFF_CLIENT_HEADER, withGuestPrep } from './guest-delay';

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
    private readonly localBranch: LocalBranchService,
    private readonly menuService: MenuService,
    private readonly tablesService: TablesService,
    private readonly ordersService: OrdersService,
    private readonly licenceService: LicenceService,
  ) {}

  /**
   * The signed licence for the tablets in this cafe.
   *
   * Unauthenticated like the rest of this controller, and safe to be: the
   * body is what the cloud signed, and it names only this branch, its plan
   * and two dates. A tablet verifies that signature against the public key
   * built into it, so nothing here can hand a tablet more time than the cloud
   * gave the cafe.
   *
   * `state` is for the tablet to know the difference between «no licence
   * yet», which blocks nothing, and «this cafe is not enforced», which turns
   * the tablet's own ladder off. Those two are the box's word rather than the
   * cloud's — the same gap the box itself accepts for `NOT_ENFORCED`, one
   * step further out. Faking either takes the LAN, and a tablet keeps riding
   * on the licence it already holds regardless.
   */
  @Get('licence')
  @ApiOperation({ summary: 'The signed licence, for the guest tablets on this LAN' })
  licence() {
    const { state, signed } = this.licenceService.forTablets();
    return signed === null ? { state } : { state, ...signed };
  }

  @Get('menu/catalog')
  @ApiOperation({ summary: 'Active catalog — categories, dishes, extras, combos' })
  async getCatalog(@Headers(STAFF_CLIENT_HEADER) client?: string) {
    const ctx = await this.localBranch.context();
    const catalog = await this.menuService.getCatalog(ctx);
    // #170: планшет — гость; время блюд с запасом «не успеваем на N%».
    // Касса читает этот же адрес и правит по нему блюда — ей как есть,
    // иначе раздутое время уйдёт обратно в блюдо (она шлёт заголовок).
    if (isStaffClient(client)) return catalog;
    return withGuestPrep(catalog, await this.delayPercent(ctx.branchId));
  }

  /** «Не успеваем на N%» филиала (#170); 0, если не задан. */
  private async delayPercent(branchId: string): Promise<number> {
    const b = await this.prisma.branch.findUnique({ where: { id: branchId }, select: { delayPercent: true } });
    return b?.delayPercent ?? 0;
  }

  @Get('menu/items/:id')
  @ApiOperation({
    summary: 'One active menu item by id — dish or combo',
    description:
      'Looks up a dish first, then a combo. Response includes itemType so the client ' +
      'does not need separate endpoints. Inactive/deleted items return 404.',
  })
  async getMenuItem(@Param('id') id: string, @Headers(STAFF_CLIENT_HEADER) client?: string) {
    const ctx = await this.localBranch.context();
    const item = await this.menuService.getPublicMenuItem(ctx, id);
    if (isStaffClient(client)) return item;
    return withGuestPrep(item, await this.delayPercent(ctx.branchId));
  }

  @Get('halls')
  @ApiOperation({ summary: 'Halls at this branch' })
  async listHalls() {
    return this.tablesService.listHalls(await this.localBranch.context());
  }

  @Get('tables')
  @ApiOperation({ summary: 'Tables at this branch' })
  async listTables() {
    return this.tablesService.listTables(await this.localBranch.context(), {});
  }

  @Get('floor-plan')
  @ApiOperation({ summary: 'Halls + tables in one call' })
  async getFloorPlan() {
    return this.tablesService.getFloorPlan(await this.localBranch.context());
  }

  /// Как выглядит кафе — отдельно от меню.
  ///
  /// Цвет и тема ехали только с каталогом, а каталог тянет планшет уже
  /// после выбора стола. Экран выбора — первое, что видит персонал, ставя
  /// планшет на стол, и рисовался он в цвете сборки: кафе с золотой темой
  /// встречало красной кнопкой, которая через экран становилась золотой.
  ///
  /// Та же пара, что и внутри каталога, слово в слово: планшету всё равно,
  /// откуда она пришла, а на этом экране нужна только она.
  @Get('appearance')
  @ApiOperation({ summary: 'The cafe colour and the look it chose' })
  async getAppearance() {
    const ctx = await this.localBranch.context();
    const [branch, page] = await Promise.all([
      this.prisma.branch.findUnique({
        where: { id: ctx.branchId },
        select: { themeColor: true, secondColor: true },
      }),
      this.prisma.branchPageSettings.findUnique({
        where: { branchId: ctx.branchId },
        select: { settings: true },
      }),
    ]);
    return {
      accent: branch?.themeColor ?? null,
      // Второй цвет кафе — тёмный тон, из которого планшет выводит свои
      // фон, линии и цвет текста. Null у кафе, которое его не выбирало, и
      // тогда планшет красит ровно так, как красил.
      second: branch?.secondColor ?? null,
      page: page?.settings ?? null,
    };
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
    const ctx = await this.localBranch.context();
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
}

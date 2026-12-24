import {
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
import { OrdersService } from './orders.service';
import { CreateOrderDto } from './dto/create-order.dto';
import { QuoteOrderDto } from './dto/quote-order.dto';
import { SetBookingFeeDto } from './dto/booking-fee.dto';
import { ChangeOrderTypeDto } from './dto/change-order-type.dto';
import { UpdateOrderDetailsDto } from './dto/update-order-details.dto';
import { SplitOrderDto } from './dto/split-order.dto';
import { MoveOrderDto } from './dto/move-order.dto';
import { MergeOrderDto } from './dto/merge-order.dto';
import { RequestBillDto } from './dto/request-bill.dto';
import { AddItemDto } from './dto/add-item.dto';
import { AddOrderServiceChargeDto, SetServiceChargesDto } from './dto/order-service-charge.dto';
import { AddItemsDto } from './dto/add-items.dto';
import { UpdateItemDto } from './dto/update-item.dto';
import { RequestItemCancelDto, SettleItemCancelDto } from './dto/cancel-item.dto';
import { SetItemServedDto } from './dto/set-item-served.dto';
import { CancelOrderDto } from './dto/cancel-order.dto';
import { MoveItemsDto } from './dto/move-items.dto';
import { RejectItemsDto } from './dto/reject-items.dto';
import { OrderQueryDto } from './dto/order-query.dto';
import { httpFail } from '../../common/utils/http-fail';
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

  @Get('earnings')
  @RequirePermission('orders.view')
  @ApiOperation({
    summary: "Service charge earned on the caller's own orders",
    description:
      'The branch adds a percentage to every bill and that is what the floor takes home; ' +
      'there is no separate tip field. Settled orders only, scoped like the order list.',
  })
  earnings(@CurrentContext() ctx: RequestContext) {
    return this.ordersService.earnings(ctx);
  }

  @Get('counts')
  @RequirePermission('orders.view')
  @ApiOperation({
    summary: 'How much delivery and takeaway is on the go, and how much is unclaimed',
  })
  counts(@CurrentContext() ctx: RequestContext) {
    return this.ordersService.tableLessCounts(ctx.branchId);
  }

  @Get('active')
  @RequirePermission('orders.view')
  @ApiOperation({
    summary: "The table's single active order (PENDING/OPEN/in-service), or null",
  })
  async getActiveOrder(
    @CurrentContext() ctx: RequestContext,
    @Query('tableId') tableId: string,
  ) {
    // Wrapped so the client never has to decode a bare `null` body.
    return { order: await this.ordersService.getActiveForTable(ctx, tableId) };
  }

  @Get('from-table')
  @RequirePermission('orders.view')
  @ApiOperation({
    summary:
      'Open takeaway/delivery orders a guest put through on this table\'s tablet (Rasul, 11 Dec 2026). ' +
      'A waiter sees them when the table is theirs or nobody holds it.',
  })
  async listFromTable(
    @CurrentContext() ctx: RequestContext,
    @Query() query: PendingOrderQueryDto,
  ) {
    if (!query.tableId) httpFail(400, 'tableId is required');
    return { orders: await this.ordersService.listFromTable(ctx, query.tableId!) };
  }

  /// Для выбора района при заказе на доставку. Пусто — служба не подключена.
  @Get('delivery-regions')
  @RequirePermission('orders.create')
  @ApiOperation({ summary: 'Districts of the courier service with the delivery price to each' })
  async deliveryRegions(@CurrentContext() ctx: RequestContext) {
    return { regions: await this.ordersService.deliveryRegions(ctx) };
  }

  @Get(':id')
  @RequirePermission('orders.view')
  @ApiOperation({ summary: 'Get one order with its items' })
  getOrder(@CurrentContext() ctx: RequestContext, @Param('id') id: string) {
    return this.ordersService.getOrder(ctx, id);
  }

  /// Deliberately above POST / so the two read as one pair: price the basket,
  /// then send it. Both take the same items.
  @Post('quote')
  @RequirePermission('orders.create')
  @ApiOperation({
    summary: 'Price a basket without creating anything — subtotal, promotions, total',
  })
  quote(@CurrentContext() ctx: RequestContext, @Body() dto: QuoteOrderDto) {
    return this.ordersService.quote(ctx, dto);
  }

  @Post()
  @RequirePermission('orders.create')
  @ApiOperation({ summary: 'Open a new OPEN order — requires an open shift' })
  createOrder(@CurrentContext() ctx: RequestContext, @Body() dto: CreateOrderDto) {
    return this.ordersService.createOrder(ctx, dto);
  }

  @Post(':id/items')
  @RequirePermission('orders.create')
  @ApiOperation({ summary: 'Add a dish or combo to an order (PENDING/OPEN only)' })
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

  /// Услуги филиала на заказе: VIP-комната, пробковый сбор, «Персонал —
  /// минус 20%». Право то же, что на правку заказа: кто ведёт заказ, тот и
  /// ставит услугу — отдельного права на скидку здесь нет намеренно.
  /// Во что заказ обошёлся кафе по техкартам — касса показывает это рядом с
  /// «По закупочной», вместе со строками без себестоимости.
  @Get(':id/cost')
  @RequirePermission('orders.cost_price')
  @ApiOperation({ summary: 'Tech-card cost of an order and lines that have none' })
  orderCost(@CurrentContext() ctx: RequestContext, @Param('id') id: string) {
    return this.ordersService.orderCost(ctx, id);
  }

  @Post(':id/service-charges')
  // Админ филиала ставит «По закупочной», хотя заказов сам не ведёт.
  @RequirePermission('orders.create', 'orders.cost_price')
  @ApiOperation({ summary: "Put one of the branch's services on an order" })
  addServiceCharge(
    @CurrentContext() ctx: RequestContext,
    @Param('id') id: string,
    @Body() dto: AddOrderServiceChargeDto,
  ) {
    return this.ordersService.addServiceCharge(ctx, id, dto.serviceChargeId);
  }

  @Put(':id/service-charges')
  // Админ филиала ставит «По закупочной», хотя заказов сам не ведёт.
  @RequirePermission('orders.create', 'orders.cost_price')
  @ApiOperation({ summary: 'Весь набор услуг заказа разом, с причиной снятия' })
  setServiceCharges(
    @CurrentContext() ctx: RequestContext,
    @Param('id') id: string,
    @Body() dto: SetServiceChargesDto,
  ) {
    return this.ordersService.setServiceCharges(ctx, id, dto);
  }

  @Delete(':id/service-charges/:rowId')
  // Админ филиала ставит «По закупочной», хотя заказов сам не ведёт.
  @RequirePermission('orders.create', 'orders.cost_price')
  @ApiOperation({ summary: 'Take a service off an order' })
  removeServiceCharge(
    @CurrentContext() ctx: RequestContext,
    @Param('id') id: string,
    @Param('rowId') rowId: string,
  ) {
    return this.ordersService.removeServiceCharge(ctx, id, rowId);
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

  @Patch(':id/booking-fee')
  @RequirePermission('orders.create')
  @ApiOperation({ summary: "Change or remove what this order is charged for its table" })
  setBookingFee(
    @CurrentContext() ctx: RequestContext,
    @Param('id') id: string,
    @Body() dto: SetBookingFeeDto,
  ) {
    return this.ordersService.setBookingFee(ctx, id, dto);
  }

  @Patch(':id/type')
  @RequirePermission('orders.create')
  @ApiOperation({
    summary: 'Move an order between takeaway and delivery — the guest changed their mind',
  })
  changeOrderType(
    @CurrentContext() ctx: RequestContext,
    @Param('id') id: string,
    @Body() dto: ChangeOrderTypeDto,
  ) {
    return this.ordersService.changeOrderType(ctx, id, dto);
  }

  @Patch(':id/details')
  @RequirePermission('orders.create')
  @ApiOperation({
    summary: 'Fix what the guest dictated — name, phone, address, trip price, note',
    description:
      'A field left out of the body is left alone; an empty string clears it. ' +
      'A delivery cannot have its address cleared.',
  })
  updateOrderDetails(
    @CurrentContext() ctx: RequestContext,
    @Param('id') id: string,
    @Body() dto: UpdateOrderDetailsDto,
  ) {
    return this.ordersService.updateOrderDetails(ctx, id, dto);
  }

  @Patch(':id/table')
  @RequirePermission('orders.create')
  @ApiOperation({ summary: 'The guests moved — carry the order to another free table' })
  moveToTable(
    @CurrentContext() ctx: RequestContext,
    @Param('id') id: string,
    @Body() dto: MoveOrderDto,
  ) {
    return this.ordersService.moveToTable(ctx, id, dto);
  }

  @Post(':id/merge')
  @RequirePermission('orders.create')
  @ApiOperation({
    summary: 'Pour a takeaway, delivery or staff order into another open one of the same kind',
    description:
      'Every line goes over with its kitchen state (nothing prints again; stations already ' +
      'cooking get a "moved" note), services the target lacks go too, the target keeps its ' +
      'number, address, courier and delivery price. This order is cancelled empty. Refused ' +
      'when this order has money on it, a courier holds it, the kinds differ, or the target ' +
      'is not live.',
  })
  mergeInto(
    @CurrentContext() ctx: RequestContext,
    @Param('id') id: string,
    @Body() dto: MergeOrderDto,
  ) {
    return this.ordersService.mergeInto(ctx, id, dto);
  }

  @Post(':id/split')
  @RequirePermission('orders.create')
  @ApiOperation({
    summary: 'Take some lines out into a new order of their own',
    description:
      'For a table where new guests ordered on top of a bill nobody closed. The picked lines ' +
      '(whole, or part of a line) go to a new order — at a free table if one is named, else ' +
      'with no table — with their kitchen state, so nothing prints again. Refused on a paid, ' +
      'closed, cancelled or delivery order, and when nothing would be left behind.',
  })
  splitOrder(
    @CurrentContext() ctx: RequestContext,
    @Param('id') id: string,
    @Body() dto: SplitOrderDto,
  ) {
    return this.ordersService.splitOrder(ctx, id, dto);
  }

  @Post(':id/items/:itemId/cancel-request')
  @RequirePermission('orders.create')
  @ApiOperation({
    summary: 'Waiter: the guest refused this line — asks a cashier to take it off',
    description:
      'Prints a stop ticket to the line\'s station immediately. The line stays on ' +
      'the bill until a cashier settles it with POST .../cancel.',
  })
  requestItemCancel(
    @CurrentContext() ctx: RequestContext,
    @Param('id') id: string,
    @Param('itemId') itemId: string,
    @Body() dto: RequestItemCancelDto,
  ) {
    return this.ordersService.requestItemCancel(ctx, id, itemId, dto);
  }

  @Delete(':id/items/:itemId/cancel-request')
  @RequirePermission('orders.cancel')
  @ApiOperation({ summary: 'Cashier: turn down a refusal — the dish stands and is billed' })
  rejectItemCancel(
    @CurrentContext() ctx: RequestContext,
    @Param('id') id: string,
    @Param('itemId') itemId: string,
  ) {
    return this.ordersService.rejectItemCancel(ctx, id, itemId);
  }

  @Post(':id/items/:itemId/cancel')
  @RequirePermission('orders.cancel')
  @ApiOperation({
    summary: 'Cashier: take a refused line off the order and decide who pays',
  })
  settleItemCancel(
    @CurrentContext() ctx: RequestContext,
    @Param('id') id: string,
    @Param('itemId') itemId: string,
    @Body() dto: SettleItemCancelDto,
  ) {
    return this.ordersService.settleItemCancel(ctx, id, itemId, dto);
  }

  @Patch(':id/items/:itemId/served')
  @RequirePermission('orders.create')
  @ApiOperation({ summary: 'Mark an order line served to the guest (or undo it)' })
  setItemServed(
    @CurrentContext() ctx: RequestContext,
    @Param('id') id: string,
    @Param('itemId') itemId: string,
    @Body() dto: SetItemServedDto,
  ) {
    return this.ordersService.setItemServed(ctx, id, itemId, dto);
  }

  @Post(':id/items/batch')
  @RequirePermission('orders.create')
  @ApiOperation({ summary: 'Add several items at once — a waiter\'s tray, in one request' })
  addItems(
    @CurrentContext() ctx: RequestContext,
    @Param('id') id: string,
    @Body() dto: AddItemsDto,
  ) {
    return this.ordersService.addItems(ctx, id, dto);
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

  @Post(':id/served')
  // The same right as taking and changing an order: this is the floor's own
  // work, done by whoever is standing in front of the guest. A separate
  // permission can be carved out later if a cafe ever wants a role that may
  // take orders but not hand them over; none does today.
  @RequirePermission('orders.create')
  @ApiOperation({
    summary:
      'Mark an order handed to the guest — a waiter serves a table, a cashier ' +
      'hands over a takeaway. Clears it from the kitchen pickup column, and ' +
      'does not wait for payment.',
  })
  markServed(@CurrentContext() ctx: RequestContext, @Param('id') id: string) {
    return this.ordersService.markServed(ctx, id);
  }

  @Post(':id/accept-items')
  @RequirePermission('orders.create')
  @ApiOperation({
    summary:
      'Accept the items a guest added to an already-accepted order — sends them to the kitchen',
  })
  acceptPendingItems(@CurrentContext() ctx: RequestContext, @Param('id') id: string) {
    return this.ordersService.acceptPendingItems(ctx, id);
  }

  @Post(':id/reject-items')
  @RequirePermission('orders.create')
  @ApiOperation({
    summary: 'Turn down the items a guest ordered but a waiter has not accepted',
    description:
      'The other half of accept-items, and the button next to it on the floor. The lines were ' +
      'never printed and are not on the bill yet, so nothing is sent to the kitchen and no ' +
      'cashier has to settle them. If that leaves the order with nothing to charge for, the ' +
      'order itself is cancelled and the table goes free.',
  })
  rejectPendingItems(
    @CurrentContext() ctx: RequestContext,
    @Param('id') id: string,
    @Body() dto: RejectItemsDto,
  ) {
    return this.ordersService.rejectPendingItems(ctx, id, dto);
  }

  @Post(':id/move-items')
  @RequirePermission('orders.create')
  @ApiOperation({
    summary: 'Move the items a guest ordered into another bill of the same table',
    description:
      'A table that asked to pay separately has more than one bill, and the tablet puts the ' +
      "guest's order on the main one — the guest said nothing about bills. The waiter picks the " +
      'bill at the table. Only items nobody has accepted move, and they stay waiting: the ' +
      'kitchen hears about them when the waiter sends them, as always.',
  })
  movePendingItems(
    @CurrentContext() ctx: RequestContext,
    @Param('id') id: string,
    @Body() dto: MoveItemsDto,
  ) {
    return this.ordersService.movePendingItems(ctx, id, dto);
  }

  @Post(':id/bill')
  @RequirePermission('orders.create')
  @ApiOperation({
    summary: "Print the guest's bill and record that it was asked for",
    description:
      'First of the two moves that close an order: the bill comes out, then the guest pays. ' +
      'Printing is best-effort — a branch with no receipt printer still gets the request recorded.',
  })
  requestBill(
    @CurrentContext() ctx: RequestContext,
    @Param('id') id: string,
    @Body() dto: RequestBillDto,
  ) {
    return this.ordersService.requestBill(ctx, id, dto);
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

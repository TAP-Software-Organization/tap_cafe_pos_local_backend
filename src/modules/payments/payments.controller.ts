import { Body, Controller, Get, Param, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '../../common/guards/auth.guard';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { CurrentContext } from '../../common/decorators/current-context.decorator';
import type { RequestContext } from '../../common/types/request-context';
import { PaymentsService } from './payments.service';
import { CapturePaymentDto } from './dto/capture-payment.dto';
import { CloseOrderDto } from './dto/close-order.dto';
import { CourierReturnedDto } from './dto/courier-returned.dto';
import { RefundPaymentDto } from './dto/refund-payment.dto';

/// Who may say at the till that a delivery has reached the guest: whoever
/// takes the courier's money, or whoever hands out deliveries.
export const DELIVERED_AT_TILL_PERMISSIONS = ['payments.capture', 'delivery.assign'] as const;

/// Who may give a courier their money back for food that came back.
export const COURIER_RETURN_PERMISSIONS = [
  'payments.capture',
  'payments.void',
  'payments.refund',
] as const;

@ApiTags('payments')
@Controller()
@UseGuards(AuthGuard, PermissionGuard)
@ApiBearerAuth()
export class PaymentsController {
  constructor(private readonly paymentsService: PaymentsService) {}

  @Get('orders/:id/payments')
  @RequirePermission('orders.view')
  @ApiOperation({ summary: 'List payments for an order' })
  listPayments(@CurrentContext() ctx: RequestContext, @Param('id') orderId: string) {
    return this.paymentsService.listPayments(ctx, orderId);
  }

  @Post('orders/:id/payments')
  @RequirePermission('payments.capture')
  @ApiOperation({ summary: 'Capture a cash or card payment — order closes once fully covered; a DELIVERY only gets paidAt (it closes when the courier has delivered)' })
  capturePayment(
    @CurrentContext() ctx: RequestContext,
    @Param('id') orderId: string,
    @Body() dto: CapturePaymentDto,
  ) {
    return this.paymentsService.capturePayment(ctx, orderId, dto);
  }

  @Post('payments/:id/void')
  @RequirePermission('payments.void')
  @ApiOperation({ summary: 'Void a captured payment (same-session mistake, not a closed order)' })
  voidPayment(@CurrentContext() ctx: RequestContext, @Param('id') paymentId: string) {
    return this.paymentsService.voidPayment(ctx, paymentId);
  }

  @Post('payments/:id/refund')
  @RequirePermission('payments.refund')
  @ApiOperation({ summary: 'Refund a captured payment, in full or in part — refunds are new rows, never mutations' })
  refundPayment(
    @CurrentContext() ctx: RequestContext,
    @Param('id') paymentId: string,
    @Body() dto: RefundPaymentDto,
  ) {
    return this.paymentsService.refundPayment(ctx, paymentId, dto);
  }

  @Post('orders/:id/courier-returned')
  // A cashier may press it (Rasul, 17 Oct 2026): the courier stands at the
  // till with the food, and the money going back is exactly what that
  // courier paid on this one failed delivery — nothing a cashier could steer
  // elsewhere. So the right to take a payment opens it, alongside the general
  // void/refund rights; those stay with whoever has them and are not handed
  // to a cashier by this route. Any one of the three is enough.
  @RequirePermission(...COURIER_RETURN_PERMISSIONS)
  @ApiOperation({
    summary: 'Food of a failed delivery is back — refund the courier, then cancel or keep the order',
    description:
      'Only for a DELIVERY whose delivery is FAILED and whose order is not delivered, closed ' +
      'or cancelled. Every captured payment is refunded in full (new REFUNDED rows in the ' +
      'open shift, reason "Доставка не удалась — еда вернулась"). Then, with cancel=true ' +
      '(default) the order is CANCELLED; with cancel=false it is left as it is for another ' +
      'courier, who pays at pickup. A CARD delivery (courierDue 0) gets no ' +
      'refunds. Returns the order with its payments.',
  })
  courierReturned(
    @CurrentContext() ctx: RequestContext,
    @Param('id') orderId: string,
    @Body() dto: CourierReturnedDto,
  ) {
    return this.paymentsService.courierReturned(ctx, orderId, dto);
  }

  @Post('orders/:id/delivered')
  @RequirePermission(...DELIVERED_AT_TILL_PERMISSIONS)
  @ApiOperation({
    summary: 'The courier has handed a delivery over — said at the till; a paid one closes',
    description:
      'For a DELIVERY the kitchen has had, not failed, closed or cancelled. The delivery row ' +
      'goes DELIVERED and the order DELIVERED; when the courier has paid (or a card delivery ' +
      'is paid in full) the order closes at once. Idempotent: an order already closed after ' +
      'delivery comes back unchanged. Returns the order with its payments.',
  })
  markDelivered(@CurrentContext() ctx: RequestContext, @Param('id') orderId: string) {
    return this.paymentsService.markDelivered(ctx, orderId);
  }

  @Post('orders/:id/close')
  @RequirePermission('payments.capture')
  @ApiOperation({
    summary: 'Close an order',
    description:
      'A fully-paid bill closes with no body. A short one needs writeOffReason — ' +
      'the difference is recorded against the order as a write-off.',
  })
  closeOrder(
    @CurrentContext() ctx: RequestContext,
    @Param('id') orderId: string,
    @Body() dto: CloseOrderDto,
  ) {
    return this.paymentsService.closeOrder(ctx, orderId, dto);
  }
}

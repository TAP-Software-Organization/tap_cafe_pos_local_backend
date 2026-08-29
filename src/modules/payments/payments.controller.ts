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
import { RefundPaymentDto } from './dto/refund-payment.dto';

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
  @ApiOperation({ summary: 'Capture a cash or card payment — order moves to PAID once fully covered' })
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

import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service';
import { httpFail } from '../../common/utils/http-fail';
import { money, round2, ZERO, Money } from '../../common/utils/money';
import { RequestContext } from '../../common/types/request-context';
import { CapturePaymentDto } from './dto/capture-payment.dto';
import { RefundPaymentDto } from './dto/refund-payment.dto';

const TERMINAL_STATUSES = ['PAID', 'CLOSED', 'CANCELLED'];

@Injectable()
export class PaymentsService {
  constructor(private readonly prisma: PrismaService) {}

  async listPayments(ctx: RequestContext, orderId: string) {
    await this.findOwnedOrder(orderId, ctx.branchId);
    return this.prisma.orderPayment.findMany({
      where: { orderId },
      orderBy: { createdAt: 'asc' },
    });
  }

  async capturePayment(ctx: RequestContext, orderId: string, dto: CapturePaymentDto) {
    const order = await this.findOwnedOrder(orderId, ctx.branchId);
    if (TERMINAL_STATUSES.includes(order.orderStatus)) {
      httpFail(400, 'Order is already paid, closed, or cancelled');
    }

    let changeAmount = ZERO;
    if (dto.type === 'CASH' && dto.givenAmount !== undefined) {
      if (money(dto.givenAmount).lt(dto.amount)) {
        httpFail(400, 'Given amount is less than the payment amount');
      }
      changeAmount = round2(money(dto.givenAmount).sub(dto.amount));
    }

    await this.prisma.$transaction(
      async (tx) => {
        await tx.orderPayment.create({
          data: {
            orderId,
            branchId: ctx.branchId,
            shiftId: order.shiftId,
            type: dto.type,
            amount: dto.amount,
            givenAmount: dto.givenAmount,
            changeAmount,
            cardLastFour: dto.cardLastFour,
            cardBrand: dto.cardBrand,
            status: 'CAPTURED',
            createdBy: ctx.userId,
            capturedAt: new Date(),
          },
        });
        await this.syncAmountPaid(orderId, tx);
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );

    return this.findOwnedOrder(orderId, ctx.branchId);
  }

  async voidPayment(ctx: RequestContext, paymentId: string) {
    const payment = await this.findOwnedPayment(paymentId, ctx.branchId);
    if (payment.status !== 'CAPTURED') {
      httpFail(400, 'Only a captured payment can be voided');
    }
    const order = await this.prisma.order.findUniqueOrThrow({ where: { id: payment.orderId } });
    if (order.orderStatus === 'CLOSED') {
      httpFail(400, 'Cannot void a payment on a closed order — issue a refund instead');
    }

    await this.prisma.orderPayment.update({
      where: { id: paymentId },
      data: { status: 'VOIDED', voidedAt: new Date() },
    });

    const amountPaid = await this.syncAmountPaid(payment.orderId);
    if (order.orderStatus === 'PAID' && amountPaid.lt(order.total)) {
      // Voiding a payment that had completed the sale reopens it for
      // payment — the order isn't un-cooked, just un-paid.
      await this.prisma.order.update({
        where: { id: payment.orderId },
        data: { orderStatus: 'READY', paidAt: null },
      });
    }

    return this.prisma.orderPayment.findUniqueOrThrow({ where: { id: paymentId } });
  }

  async refundPayment(ctx: RequestContext, paymentId: string, dto: RefundPaymentDto) {
    const payment = await this.findOwnedPayment(paymentId, ctx.branchId);
    if (payment.status !== 'CAPTURED') {
      httpFail(400, 'Only a captured payment can be refunded');
    }

    // The refundable balance is read and consumed in one Serializable
    // transaction: two concurrent refunds can no longer each see the full
    // balance and both succeed (over-refund). The loser aborts.
    return this.prisma.$transaction(
      async (tx) => {
        const alreadyRefunded = await tx.orderPayment.aggregate({
          where: { refundOf: paymentId, status: 'REFUNDED' },
          _sum: { amount: true },
        });
        const refundable = round2(money(payment.amount).sub(alreadyRefunded._sum.amount ?? 0));
        const refundAmount = round2(money(dto.amount ?? refundable));
        if (refundAmount.lte(0) || refundAmount.gt(refundable)) {
          httpFail(400, `Refund amount exceeds the refundable balance (${refundable})`);
        }

        const refund = await tx.orderPayment.create({
          data: {
            orderId: payment.orderId,
            branchId: ctx.branchId,
            shiftId: payment.shiftId,
            type: payment.type,
            amount: refundAmount,
            status: 'REFUNDED',
            refundOf: payment.id,
            refundReason: dto.reason,
            createdBy: ctx.userId,
            refundedAt: new Date(),
          },
        });

        // Refunds are a financial adjustment, not an operational rewind — a
        // CLOSED order stays CLOSED even after a later refund.
        await this.syncAmountPaid(payment.orderId, tx);
        return refund;
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
  }

  async closeOrder(ctx: RequestContext, orderId: string) {
    const order = await this.findOwnedOrder(orderId, ctx.branchId);
    if (order.orderStatus !== 'PAID') {
      httpFail(400, 'Order must be fully PAID before it can be closed');
    }
    return this.prisma.order.update({
      where: { id: orderId },
      data: { orderStatus: 'CLOSED', closedAt: new Date() },
    });
  }

  // ---------------------------------------------------------------------
  // Shared helpers
  // ---------------------------------------------------------------------

  private async syncAmountPaid(
    orderId: string,
    db: Prisma.TransactionClient = this.prisma,
  ): Promise<Money> {
    const [captured, refunded] = await Promise.all([
      db.orderPayment.aggregate({
        where: { orderId, status: 'CAPTURED' },
        _sum: { amount: true },
      }),
      db.orderPayment.aggregate({
        where: { orderId, status: 'REFUNDED' },
        _sum: { amount: true },
      }),
    ]);
    const amountPaid = round2(
      money(captured._sum.amount ?? 0).sub(refunded._sum.amount ?? 0),
    );

    const order = await db.order.findUniqueOrThrow({ where: { id: orderId } });
    const data: Record<string, unknown> = { amountPaid };
    if (amountPaid.gte(order.total) && !['PAID', 'CLOSED'].includes(order.orderStatus)) {
      data.orderStatus = 'PAID';
      data.paidAt = new Date();
    }
    await db.order.update({ where: { id: orderId }, data });
    return amountPaid;
  }

  private async findOwnedOrder(id: string, branchId: string) {
    const order = await this.prisma.order.findUnique({ where: { id }, include: { payments: true } });
    if (!order || order.branchId !== branchId) {
      throw new NotFoundException('Order not found');
    }
    return order;
  }

  private async findOwnedPayment(id: string, branchId: string) {
    const payment = await this.prisma.orderPayment.findUnique({ where: { id } });
    if (!payment || payment.branchId !== branchId) {
      throw new NotFoundException('Payment not found');
    }
    return payment;
  }
}

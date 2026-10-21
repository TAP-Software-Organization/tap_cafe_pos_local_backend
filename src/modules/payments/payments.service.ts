import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service';
import { httpFail } from '../../common/utils/http-fail';
import { money, round2, ZERO, Money } from '../../common/utils/money';
import { RequestContext } from '../../common/types/request-context';
import { OrdersService } from '../orders/orders.service';
import { TablesService } from '../tables/tables.service';
import { StockLedgerService } from '../stock/stock-ledger.service';
import { CapturePaymentDto } from './dto/capture-payment.dto';
import { CloseOrderDto } from './dto/close-order.dto';
import { RefundPaymentDto } from './dto/refund-payment.dto';

const TERMINAL_STATUSES = ['CLOSED', 'CANCELLED'];

@Injectable()
export class PaymentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tables: TablesService,
    private readonly orders: OrdersService,
    private readonly stock: StockLedgerService,
  ) {}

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

    // A bill can be settled in several goes — half cash, half card — so each
    // capture is checked against what is still owed rather than the total.
    // Without this the shift would report more money taken than was charged.
    const remaining = round2(money(order.total).sub(order.amountPaid));
    if (remaining.lte(0)) httpFail(400, 'This order is already paid in full');
    if (money(dto.amount).gt(remaining)) {
      httpFail(400, `Payment exceeds the ${remaining.toFixed(2)} still owed`);
    }

    let changeAmount = ZERO;
    if (dto.type === 'CASH' && dto.givenAmount !== undefined) {
      if (money(dto.givenAmount).lt(dto.amount)) {
        httpFail(400, 'Given amount is less than the payment amount');
      }
      changeAmount = round2(money(dto.givenAmount).sub(dto.amount));
    }

    // A POS order carries its own shift; a customer/online order does not, but a
    // till payment is always taken during an open shift, so attribute it there.
    const paymentShiftId =
      order.shiftId ??
      (
        await this.prisma.shift.findFirst({
          where: { branchId: ctx.branchId, status: 'OPEN' },
          select: { id: true },
        })
      )?.id;
    if (!paymentShiftId) httpFail(400, 'No open shift to record this payment against');

    let settled: { closedNow: boolean; tableId: string | null } | undefined;
    await this.prisma.$transaction(
      async (tx) => {
        await tx.orderPayment.create({
          data: {
            orderId,
            branchId: ctx.branchId,
            shiftId: paymentShiftId,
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
        settled = await this.syncAmountPaid(orderId, tx);
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );

    // Outside the transaction, so the order really is closed by the time the
    // table is checked for live orders.
    if (settled?.closedNow) {
      await this.tables.releaseIfNoActiveOrders(settled.tableId);
    }

    const updated = await this.findOwnedOrder(orderId, ctx.branchId);
    // Every device showing this table needs to hear it: the order is closed
    // and the table is free again.
    await this.orders.notifyOrderChanged(updated, 'ORDER_UPDATED', updated);
    return updated;
  }

  async voidPayment(ctx: RequestContext, paymentId: string) {
    const payment = await this.findOwnedPayment(paymentId, ctx.branchId);
    if (payment.status !== 'CAPTURED') {
      httpFail(400, 'Only a captured payment can be voided');
    }
    const order = await this.prisma.order.findUniqueOrThrow({ where: { id: payment.orderId } });
    // Settling the bill now closes the order outright, so "closed" no longer
    // means "finished with". A cashier who keys the wrong amount must still be
    // able to take it back; only an order closed without any money behind it
    // (paidAt never set) is genuinely done.
    if (order.orderStatus === 'CLOSED' && order.paidAt === null) {
      httpFail(400, 'Cannot void a payment on a closed order — issue a refund instead');
    }

    await this.prisma.orderPayment.update({
      where: { id: paymentId },
      data: { status: 'VOIDED', voidedAt: new Date() },
    });

    const { amountPaid } = await this.syncAmountPaid(payment.orderId);
    const stillCovered = amountPaid.gte(order.total);
    if (order.orderStatus === 'CLOSED' && !stillCovered) {
      // Voiding the payment that settled the bill puts the order back in
      // service — it isn't un-cooked, just un-paid — and the guests are
      // evidently still at their table.
      await this.prisma.order.update({
        where: { id: payment.orderId },
        data: { orderStatus: 'READY', paidAt: null, closedAt: null },
      });
      await this.tables.markOccupied(order.tableId);
    }

    const reopened = await this.prisma.order.findUniqueOrThrow({
      where: { id: payment.orderId },
    });
    await this.orders.notifyOrderChanged(reopened, 'ORDER_UPDATED', reopened);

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

  /// Closes a bill, whether or not the money all came in.
  ///
  /// A short close used to be silent: the order went CLOSED with `amountPaid`
  /// under the total and nothing recorded why, so the difference simply
  /// vanished between the till and the books. Now the shortfall is written
  /// off by name — it needs a reason, it remembers who gave it, and the
  /// amount is kept on the order rather than inferred later by subtracting.
  async closeOrder(ctx: RequestContext, orderId: string, dto: CloseOrderDto = {}) {
    const order = await this.findOwnedOrder(orderId, ctx.branchId);
    if (TERMINAL_STATUSES.includes(order.orderStatus)) {
      httpFail(400, 'Order is already closed or cancelled');
    }

    const shortfall = round2(money(order.total).sub(order.amountPaid));
    const isShort = shortfall.gt(0);
    const reason = dto.writeOffReason?.trim();

    if (isShort && !reason) {
      httpFail(
        400,
        `This bill is ${shortfall.toFixed(2)} short — say why it is being written off`,
      );
    }
    if (!isShort && reason) {
      // Nothing is owed, so there is nothing to write off. Recording a reason
      // anyway would put a phantom loss in the books.
      httpFail(400, 'This bill is paid in full — there is nothing to write off');
    }

    const closed = await this.prisma.order.update({
      where: { id: orderId },
      data: {
        orderStatus: 'CLOSED',
        closedAt: new Date(),
        ...(isShort
          ? {
              writeOffAmount: shortfall,
              writeOffReason: reason,
              writeOffBy: ctx.userId,
              writeOffAt: new Date(),
            }
          : {}),
      },
    });
    // A bill closed short is still a bill: the kitchen cooked it and the food
    // is gone. What the guest did not pay is a write-off of money, not of
    // stock (card #112).
    await this.stock.deductForOrder(this.prisma, orderId);
    await this.tables.releaseIfNoActiveOrders(order.tableId);
    await this.orders.notifyOrderChanged(closed, 'ORDER_UPDATED', closed);
    return closed;
  }

  // ---------------------------------------------------------------------
  // Shared helpers
  // ---------------------------------------------------------------------

  private async syncAmountPaid(
    orderId: string,
    db: Prisma.TransactionClient = this.prisma,
  ): Promise<{ amountPaid: Money; closedNow: boolean; tableId: string | null }> {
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
    // Taking the last of the money finishes the order. There is no separate
    // "paid but still open" step: the cashier presses pay once, and the table
    // is free the moment the bill is settled.
    const nowClosed =
      amountPaid.gte(order.total) && order.orderStatus !== 'CLOSED';
    if (nowClosed) {
      data.orderStatus = 'CLOSED';
      data.paidAt = new Date();
      data.closedAt = new Date();
    }
    await db.order.update({ where: { id: orderId }, data });
    // Closing the bill is what takes the food off the shelves (card #112).
    // Inside this transaction, so a till that loses power between the two
    // cannot leave a paid order whose stock never moved; and idempotent, so a
    // retried close writes the same rows and changes nothing.
    if (nowClosed) await this.stock.deductForOrder(db, orderId);

    // Freeing the table is left to the caller, on purpose: this usually runs
    // inside a transaction, and releaseIfNoActiveOrders counts live orders
    // through its own connection — from out there the order still looks open,
    // so the table would stay occupied after the bill was settled.
    return { amountPaid, closedNow: nowClosed, tableId: order.tableId };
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

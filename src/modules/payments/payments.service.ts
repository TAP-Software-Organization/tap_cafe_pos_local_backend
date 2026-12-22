import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { OrderJournalService } from '../order-journal/order-journal.service';
import { PrismaService } from '../../common/prisma/prisma.service';
import { httpFail } from '../../common/utils/http-fail';
import { money, round2, ZERO, Money } from '../../common/utils/money';
import { RequestContext } from '../../common/types/request-context';
import { KitchenService } from '../kitchen/kitchen.service';
import { CustomersService } from '../customers/customers.service';
import { OrdersService } from '../orders/orders.service';
import {
  courierDelivered,
  orderFeeToCafe,
  deliveryPaid,
  paidFromPayments,
  withCourierDue,
} from '../orders/courier-due';
import { TablesService } from '../tables/tables.service';
import { StockLedgerService } from '../stock/stock-ledger.service';
import { CapturePaymentDto } from './dto/capture-payment.dto';
import { CloseOrderDto } from './dto/close-order.dto';
import { CourierReturnedDto } from './dto/courier-returned.dto';
import { RefundPaymentDto } from './dto/refund-payment.dto';

const TERMINAL_STATUSES = ['CLOSED', 'CANCELLED'];

/// Where a delivery that never reached the guest can be when the food comes
/// back: the server puts it back to READY when the courier reports a failed
/// delivery. The rest are the order's cancellable states — a delivered,
/// closed or cancelled order has nothing to take back.
const COURIER_RETURN_STATUSES = [
  'PENDING',
  'OPEN',
  'SENT_TO_KITCHEN',
  'COOKING',
  'READY',
  'OUT_FOR_DELIVERY',
];

/// The reason written on the order and on each refund when the food comes
/// back. The till shows it on the order and on the refund rows.
const COURIER_RETURN_REASON = 'Доставка не удалась — еда вернулась';

/// «Клиент не взял заказ» — the till's ready answer for a delivery the guest
/// did not take, the same words as the preset in the till's cancel dialog.
const NOT_TAKEN_REASON = 'Клиент не взял заказ';

/// What the run is marked with when the cashier says so. The courier app's
/// own reasons are NO_ANSWER / WRONG_ADDRESS / REFUSED / OTHER; the cashier's
/// one button covers both "no answer" and "refused at the door", and NO_ANSWER
/// is the commoner of the two.
const NOT_TAKEN_FAIL_REASON = 'NO_ANSWER';

@Injectable()
export class PaymentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tables: TablesService,
    private readonly orders: OrdersService,
    private readonly stock: StockLedgerService,
    private readonly journal: OrderJournalService,
    private readonly kitchen: KitchenService,
    private readonly customers: CustomersService,
  ) {}

  async listPayments(ctx: RequestContext, orderId: string) {
    await this.findOwnedOrder(orderId, ctx.branchId);
    const rows = await this.prisma.orderPayment.findMany({
      where: { orderId },
      orderBy: { createdAt: 'asc' },
      include: { createdByUser: { select: { username: true } } },
    });
    // Кто принял деньги — словом, а не id: касса показывает это в списке
    // оплат, когда оплату отменяют. Поле добавлено, остальное как было.
    return rows.map(({ createdByUser, ...row }) => ({
      ...row,
      createdByName: createdByUser?.username ?? null,
    }));
  }

  async capturePayment(ctx: RequestContext, orderId: string, dto: CapturePaymentDto) {
    const order = await this.findOwnedOrder(orderId, ctx.branchId);
    if (TERMINAL_STATUSES.includes(order.orderStatus)) {
      httpFail(400, 'Order is already paid, closed, or cancelled');
    }
    await this.orders.assertNoRunningGame(orderId);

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
        settled = await this.syncAmountPaid(orderId, tx, ctx.userId);
        const ref = { id: order.id, orderNumber: order.orderNumber };
        await this.journal.record(tx, ctx, {
          action: 'payment.captured',
          order: ref,
          amount: dto.amount,
          details: {
            type: dto.type,
            ...(dto.givenAmount !== undefined ? { given: Number(dto.givenAmount) } : {}),
            ...(changeAmount.gt(0) ? { change: Number(changeAmount) } : {}),
            ...(dto.cardLastFour ? { cardLastFour: dto.cardLastFour } : {}),
          },
        });
        if (settled.closedNow) {
          await this.journal.record(tx, ctx, {
            action: 'order.closed',
            order: ref,
            amount: order.total,
            details: { by: 'payment' },
          });
        }
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );

    // Outside the transaction, so the order really is closed by the time the
    // table is checked for live orders.
    if (settled?.closedNow) {
      await this.tables.releaseIfNoActiveOrders(settled.tableId);
      await this.orders.closeIfGuestsSettled(ctx, orderId);
    }

    const updated = await this.findOwnedOrder(orderId, ctx.branchId);
    // Every device showing this table needs to hear it: the order is closed
    // and the table is free again.
    await this.orders.notifyOrderChanged(updated, 'ORDER_UPDATED', updated);
    return updated;
  }

  /// The food of a failed delivery is back at the cafe (POST
  /// /orders/:id/courier-returned).
  ///
  /// The courier paid for the order at pickup and could not hand it over, so
  /// the courier gets the money back and the order comes off. The money goes
  /// back as refunds — new REFUNDED rows against each courier payment, written
  /// into the shift that is open now, because that is the drawer the cash
  /// leaves; with money to give back and no open shift it is refused (400),
  /// as a payment is. Nothing is voided or deleted: the shift still shows the courier
  /// paying and then being paid back.
  ///
  /// With `cancel: false` the order is kept for another courier instead: the
  /// first courier still gets their money back, the order is left as the
  /// server put it (READY), and the next courier pays at pickup — so no
  /// courier ever owes another, and there is no courier ledger to keep.
  ///
  /// A CARD delivery has no courier money in it (courierDue is 0); nothing is
  /// refunded — getting the guest's card payment back is the card provider's
  /// business, not the drawer's.
  async courierReturned(ctx: RequestContext, orderId: string, dto: CourierReturnedDto = {}) {
    const cancel = dto.cancel ?? true;
    const order = await this.findOwnedOrder(orderId, ctx.branchId);
    if (order.orderType !== 'DELIVERY') httpFail(400, 'Not a delivery order');
    const delivery = await this.prisma.delivery.findUnique({ where: { orderId } });
    const notTaken = dto.notTaken === true;
    if (notTaken) {
      // The cashier says it for a courier without the app. A run the courier
      // reported handed over is not the cashier's to undo.
      if (delivery?.status === 'DELIVERED') {
        httpFail(400, 'This delivery was handed over — it cannot come back as not taken');
      }
    } else if (delivery?.status !== 'FAILED') {
      httpFail(400, 'Only a delivery the courier could not complete can come back');
    }
    if (!COURIER_RETURN_STATUSES.includes(order.orderStatus)) {
      httpFail(400, 'This order is already delivered, closed or cancelled');
    }

    const openShiftId = (
      await this.prisma.shift.findFirst({
        where: { branchId: ctx.branchId, status: 'OPEN' },
        select: { id: true },
      })
    )?.id;
    // Read with the branch's delivery-fee rule (findOwnedOrder).
    const courierPaidNothing = order.courierDue?.isZero() ?? true;

    await this.prisma.$transaction(
      async (tx) => {
        // The run the app would have marked failed, marked here instead, so
        // the delivery board and the reports read it the same way.
        if (notTaken && delivery && delivery.status !== 'FAILED') {
          await tx.delivery.update({
            where: { orderId },
            data: {
              status: 'FAILED',
              failedAt: new Date(),
              failReason: NOT_TAKEN_FAIL_REASON,
            },
          });
        }
        if (!courierPaidNothing) {
          const captured = await tx.orderPayment.findMany({
            where: { orderId, status: 'CAPTURED' },
            orderBy: { createdAt: 'asc' },
          });
          for (const payment of captured) {
            const alreadyRefunded = await tx.orderPayment.aggregate({
              where: { refundOf: payment.id, status: 'REFUNDED' },
              _sum: { amount: true },
            });
            const refundable = round2(
              money(payment.amount).sub(alreadyRefunded._sum.amount ?? 0),
            );
            if (refundable.lte(0)) continue;
            // The cash leaves the drawer now, so it is the open shift's. The
            // shift the courier paid into may be closed and counted already —
            // writing into it would change a total somebody signed off.
            if (!openShiftId) {
              httpFail(400, 'No open shift to give the courier their money back from — open a shift first');
            }
            await tx.orderPayment.create({
              data: {
                orderId,
                branchId: ctx.branchId,
                shiftId: openShiftId!,
                type: payment.type,
                amount: refundable,
                status: 'REFUNDED',
                refundOf: payment.id,
                refundReason: COURIER_RETURN_REASON,
                createdBy: ctx.userId,
                refundedAt: new Date(),
              },
            });
            await this.journal.record(tx, ctx, {
              action: 'payment.refunded',
              order: { id: order.id, orderNumber: order.orderNumber },
              amount: refundable,
              details: { type: payment.type, paymentId: payment.id, reason: COURIER_RETURN_REASON },
            });
          }
          await this.syncAmountPaid(orderId, tx, ctx.userId);
        }

        await this.journal.record(tx, ctx, {
          action: 'courier.returned_money',
          order: { id: order.id, orderNumber: order.orderNumber },
          details: { notTaken, cancel, failReason: delivery?.failReason ?? null },
        });
        if (!cancel) return;
        // Same as an ordinary cancel: the promotions this order held are
        // released, and the reason is kept on the order.
        await tx.orderPromotion.deleteMany({ where: { orderId } });
        const reason = notTaken
          ? NOT_TAKEN_REASON
          : delivery!.failReason
            ? `${COURIER_RETURN_REASON} (${delivery!.failReason})`
            : COURIER_RETURN_REASON;
        await tx.order.update({
          where: { id: orderId },
          data: {
            orderStatus: 'CANCELLED',
            cancelledReason: reason,
            cancelledBy: ctx.userId,
            cancelledAt: new Date(),
          },
        });
        await this.journal.record(tx, ctx, {
          action: 'order.cancelled',
          order: { id: order.id, orderNumber: order.orderNumber },
          amount: order.total,
          details: { reason, by: 'courier_returned' },
        });
        // Еда вернулась — на кухне эти строки больше не висят.
        await this.kitchen.stopItemsForCancelledOrder(orderId, tx);
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );

    if (cancel) await this.tables.releaseIfNoActiveOrders(order.tableId);
    const updated = await this.findOwnedOrder(orderId, ctx.branchId);
    await this.orders.notifyOrderChanged(updated, 'ORDER_UPDATED', updated);
    return updated;
  }

  /// The courier has handed the food over, said at the till (POST
  /// /orders/:id/delivered).
  ///
  /// A delivery the courier paid for at pickup stayed "Оплачено курьером"
  /// for good when nobody tapped "Delivered" in the courier app: the courier
  /// works without it, the phone died, the cafe's own driver took the bag.
  /// That tap was the only thing that finished the order, and the till had
  /// no button for it — the order hung in the live list and in the delivery
  /// count, never closed, its ingredients never taken off the shelf.
  ///
  /// This is the same "Delivered", pressed by the cafe: the delivery row goes
  /// DELIVERED (it syncs, so the courier app and the guest see it too), the
  /// order goes DELIVERED, and a paid one closes on the spot — the rule the
  /// courier's own tap follows (see syncAmountPaid). An unpaid one stays
  /// DELIVERED, waiting for the courier's money, which then closes it.
  ///
  /// Saying it twice is harmless: an order already closed after delivery is
  /// returned as it is.
  async markDelivered(ctx: RequestContext, orderId: string) {
    const order = await this.findOwnedOrder(orderId, ctx.branchId);
    if (order.orderType !== 'DELIVERY') httpFail(400, 'Not a delivery order');
    const delivery = await this.prisma.delivery.findUnique({ where: { orderId } });
    if (order.orderStatus === 'CLOSED' && (!delivery || delivery.status === 'DELIVERED')) {
      return order;
    }
    if (TERMINAL_STATUSES.includes(order.orderStatus)) {
      httpFail(400, 'This order is already closed or cancelled');
    }
    if (delivery?.status === 'FAILED') {
      httpFail(400, 'The courier could not deliver this order — take the food back instead');
    }
    if (!order.sentAt) {
      httpFail(400, 'This order has not gone to the kitchen yet — there is nothing to deliver');
    }

    let settled: { closedNow: boolean } | undefined;
    await this.prisma.$transaction(
      async (tx) => {
        const now = new Date();
        if (delivery && delivery.status !== 'DELIVERED') {
          await tx.delivery.update({
            where: { orderId },
            data: {
              status: 'DELIVERED',
              deliveredAt: now,
              pickedUpAt: delivery.pickedUpAt ?? now,
            },
          });
        }
        // Conditional, so a cashier closing or cancelling it in between wins.
        await tx.order.updateMany({
          where: { id: orderId, orderStatus: { notIn: [...TERMINAL_STATUSES, 'DELIVERED'] as any } },
          data: { orderStatus: 'DELIVERED' },
        });
        settled = await this.syncAmountPaid(orderId, tx, ctx.userId);
        const ref = { id: order.id, orderNumber: order.orderNumber };
        await this.journal.record(tx, ctx, { action: 'courier.delivered', order: ref });
        if (settled.closedNow) {
          await this.journal.record(tx, ctx, {
            action: 'order.closed',
            order: ref,
            amount: order.total,
            details: { by: 'delivered' },
          });
        }
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );

    const updated = await this.findOwnedOrder(orderId, ctx.branchId);
    await this.orders.notifyOrderChanged(updated, 'ORDER_UPDATED', updated);
    // The delivery board draws the run from the delivery row; tell it to re-ask.
    await this.orders.notifyOrderChanged(updated, 'DELIVERY_UPDATED', {
      orderId,
      status: delivery ? 'DELIVERED' : null,
      failReason: null,
      closed: settled?.closedNow ?? false,
    });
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
    // Смена, в которую взяли деньги, уже закрыта и пересчитана: отмена задним
    // числом разошлась бы с кассой, которую сдали. Там — возврат.
    const shift = await this.prisma.shift.findUnique({
      where: { id: payment.shiftId },
      select: { status: true },
    });
    if (shift?.status === 'CLOSED') {
      httpFail(400, 'The shift this payment was taken in is closed — issue a refund instead');
    }
    // Оплаченный заказ за столом вернётся в работу и снова займёт стол. Если
    // за столом уже новый заказ, второй живой туда не встанет
    // (orders_one_active_per_table) — говорим об этом до того, как что-то
    // поменяли, а не падаем на середине.
    // Отделённый счёт (split_from_order_id) места основного не занимает —
    // он вернётся за стол рядом с любым другим; основной сталкивается только
    // с другим основным.
    if (
      order.orderStatus === 'CLOSED' &&
      order.tableId &&
      order.splitFromOrderId === null &&
      money(order.amountPaid).sub(payment.amount).lt(order.total)
    ) {
      const other = await this.prisma.order.findFirst({
        where: {
          tableId: order.tableId,
          id: { not: order.id },
          splitFromOrderId: null,
          orderStatus: { notIn: ['CLOSED', 'CANCELLED', 'PENDING'] },
        },
        select: { orderNumber: true },
      });
      if (other) {
        httpFail(
          400,
          `The table already has order №${other.orderNumber} open — close or move it before voiding this payment`,
        );
      }
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.orderPayment.update({
        where: { id: paymentId },
        data: { status: 'VOIDED', voidedAt: new Date() },
      });
      await this.journal.record(tx, ctx, {
        action: 'payment.voided',
        order: { id: order.id, orderNumber: order.orderNumber },
        amount: payment.amount,
        details: { type: payment.type, paymentId },
      });
    });

    const { amountPaid } = await this.syncAmountPaid(payment.orderId);
    const isDelivery = order.orderType === 'DELIVERY';
    const feeToCafe = await this.feeToCafe(order);
    const stillCovered = isDelivery
      ? deliveryPaid(order, amountPaid, feeToCafe)
      : amountPaid.gte(order.total);
    if (order.orderStatus === 'CLOSED' && !stillCovered) {
      // Voiding the payment that settled the bill puts the order back in
      // service — it isn't un-cooked, just un-paid — and the guests are
      // evidently still at their table. A delivery that closed because it
      // was delivered goes back to delivered-and-unpaid instead: the courier
      // is done with it, only the money is not.
      const delivered =
        isDelivery &&
        (await this.prisma.delivery.findUnique({ where: { orderId: order.id } }))?.status ===
          'DELIVERED';
      await this.prisma.order.update({
        where: { id: payment.orderId },
        data: {
          orderStatus: delivered ? 'DELIVERED' : 'READY',
          paidAt: null,
          // Не закрыт — значит, и закрывшего нет.
          closedBy: null,
          ...(delivered ? {} : { closedAt: null }),
        },
      });
      if (!isDelivery) await this.tables.markOccupied(order.tableId);
    }

    const reopened = withCourierDue(
      await this.prisma.order.findUniqueOrThrow({ where: { id: payment.orderId } }),
      feeToCafe,
    );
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
        await this.journal.record(tx, ctx, {
          action: 'payment.refunded',
          order: await tx.order.findUnique({
            where: { id: payment.orderId },
            select: { id: true, orderNumber: true },
          }),
          amount: refundAmount,
          details: { type: payment.type, paymentId, reason: dto.reason ?? null },
        });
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
    await this.orders.assertNoRunningGame(orderId);

    const shortfall = round2(money(order.total).sub(order.amountPaid));
    const isShort = shortfall.gt(0);
    // Платить нечего — списывать нечего: причину не пишем, иначе в книгах
    // появился бы убыток, которого не было. Но и не отказываем: счёт, где
    // после расчёта гостей остался ноль, касса умеет закрыть только через
    // «Закрыть без оплаты», а там причина обязательна (21 дек 2026).
    const reason = isShort ? dto.writeOffReason?.trim() : undefined;

    if (isShort && !reason) {
      httpFail(
        400,
        `This bill is ${shortfall.toFixed(2)} short — say why it is being written off`,
      );
    }

    const closed = await this.prisma.$transaction(async (tx) => {
      const row = await tx.order.update({
      where: { id: orderId },
      data: {
        orderStatus: 'CLOSED',
        closedAt: new Date(),
        closedBy: ctx.userId,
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
      await this.journal.record(tx, ctx, {
        action: isShort ? 'order.written_off' : 'order.closed',
        order: { id: order.id, orderNumber: order.orderNumber },
        amount: isShort ? shortfall : order.total,
        details: isShort
          ? { reason, total: Number(order.total), paid: Number(order.amountPaid) }
          : { by: 'close' },
      });
      // Счёт закрыт — готовое на кухне передавать уже некому.
      await this.kitchen.handOverSettledItems(orderId, tx);
      // Гость закрытого счёта попадает в справочник филиала сам.
      await this.customers.rememberFromOrder(tx, ctx.branchId, order);
      return row;
    });
    // A bill closed short is still a bill: the kitchen cooked it and the food
    // is gone. What the guest did not pay is a write-off of money, not of
    // stock (card #112).
    await this.stock.deductForOrder(this.prisma, orderId);
    await this.tables.releaseIfNoActiveOrders(order.tableId);
    await this.orders.closeIfGuestsSettled(ctx, orderId);
    const decorated = withCourierDue(closed, await this.feeToCafe(closed));
    await this.orders.notifyOrderChanged(decorated, 'ORDER_UPDATED', decorated);
    return decorated;
  }

  // ---------------------------------------------------------------------
  // Shared helpers
  // ---------------------------------------------------------------------

  /// Whether the delivery fee of this order is the cafe's (the order's own
  /// choice, else its branch's setting): what the courier owes is the whole
  /// total then. No lookup for an order that is not a delivery or that
  /// carries its own choice.
  private async feeToCafe(
    order: { orderType: string; branchId: string; deliveryFeeToCafe?: boolean | null },
    db: Prisma.TransactionClient = this.prisma,
  ): Promise<boolean> {
    return orderFeeToCafe(db, order);
  }

  private async syncAmountPaid(
    orderId: string,
    db: Prisma.TransactionClient = this.prisma,
    /// Кто сейчас действует: если этим заказ закрывается, он и «закрыл».
    actorId: string | null = null,
  ): Promise<{ amountPaid: Money; closedNow: boolean; tableId: string | null }> {
    const amountPaid = await paidFromPayments(db, orderId);

    const order = await db.order.findUniqueOrThrow({ where: { id: orderId } });
    const data: Record<string, unknown> = { amountPaid };

    if (order.orderType === 'DELIVERY') {
      // A delivery is paid by the courier at pickup and is not finished until
      // the courier has handed it over, so paying does not close it: the
      // courier's app hides closed orders, and the one in their bag vanished.
      // Paying marks it paid (paidAt) and leaves the status to the courier's
      // side. Only an order the courier has already delivered closes here —
      // the delivered-but-unpaid one the cashier is now settling. "Delivered"
      // is read off the delivery row (see courierDelivered): the order row
      // may still say READY when the courier delivered while this box was
      // offline.
      const covered = deliveryPaid(order, amountPaid, await this.feeToCafe(order, db));
      const delivery = await db.delivery.findUnique({
        where: { orderId },
        select: { status: true },
      });
      if (covered && order.paidAt === null) data.paidAt = new Date();
      if (!covered && order.paidAt !== null && order.orderStatus !== 'CLOSED') {
        data.paidAt = null;
      }
      const closeNow =
        covered &&
        courierDelivered(order, delivery) &&
        !TERMINAL_STATUSES.includes(order.orderStatus);
      if (closeNow) {
        data.orderStatus = 'CLOSED';
        // The server stamps closedAt when the courier delivers; that is the
        // moment the order was finished, so it is kept.
        data.closedAt = order.closedAt ?? new Date();
        data.closedBy = actorId;
      }
      await db.order.update({ where: { id: orderId }, data });
      // A delivery is a sale like any other: closing it takes the food off
      // the shelves (card #112). Before, a delivery closed here or by the
      // courier's "Delivered" never moved stock at all.
      if (closeNow) {
        await this.stock.deductForOrder(db, orderId);
        await this.kitchen.handOverSettledItems(orderId, db);
        // Гость попадает в справочник по закрытию счёта, чем бы тот ни был
        // закрыт. Раньше это делал только отдельный «Закрыть»; доставка и
        // «с собой», которые закрывает сама оплата, гостя теряли.
        await this.customers.rememberFromOrder(db, order.branchId, order);
      }
      return { amountPaid, closedNow: closeNow, tableId: order.tableId };
    }

    // Taking the last of the money finishes the order. There is no separate
    // "paid but still open" step: the cashier presses pay once, and the table
    // is free the moment the bill is settled.
    const nowClosed =
      amountPaid.gte(order.total) && order.orderStatus !== 'CLOSED';
    if (nowClosed) {
      data.orderStatus = 'CLOSED';
      data.paidAt = new Date();
      data.closedAt = new Date();
      data.closedBy = actorId;
    }
    await db.order.update({ where: { id: orderId }, data });
    // Closing the bill is what takes the food off the shelves (card #112).
    // Inside this transaction, so a till that loses power between the two
    // cannot leave a paid order whose stock never moved; and idempotent, so a
    // retried close writes the same rows and changes nothing.
    if (nowClosed) {
      await this.stock.deductForOrder(db, orderId);
      // Закрытый заказ с кухни снимает себя сам: готовое считается
      // переданным, а то, что ещё готовится, остаётся на раздаче.
      await this.kitchen.handOverSettledItems(orderId, db);
      await this.customers.rememberFromOrder(db, order.branchId, order);
    }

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
    return withCourierDue(order, await this.feeToCafe(order));
  }

  private async findOwnedPayment(id: string, branchId: string) {
    const payment = await this.prisma.orderPayment.findUnique({ where: { id } });
    if (!payment || payment.branchId !== branchId) {
      throw new NotFoundException('Payment not found');
    }
    return payment;
  }
}

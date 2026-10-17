import { Prisma } from '@prisma/client';
import { money, round2, Money, ZERO } from '../../common/utils/money';

/// The columns the courier's share of a delivery is worked out from. Every
/// one of them is on the order row the client already receives.
export interface CourierDueSource {
  orderType: string;
  total: Prisma.Decimal.Value;
  deliveryFee: Prisma.Decimal.Value | null;
  amountPaid: Prisma.Decimal.Value;
  paymentMethod: string | null;
}

/// What the courier pays the cafe at pickup for a delivery order.
///
/// A cash delivery: the courier hands over the bill without the delivery fee
/// (food + service − discounts), collects food and fee from the guest, and
/// keeps the fee. Nothing is owed between the cafe and the courier after that
/// (Rasul, 17 Oct 2026).
///
/// A delivery the guest pays by card (paymentMethod CARD): the courier pays
/// nothing at pickup, whether or not the card payment has come through yet —
/// the guest's money does not pass through the courier. Online card payment
/// is not live yet; the server's payAtPickup follows the same rule (null for
/// CARD), so the till and the courier app never disagree on what to collect.
/// A CARD delivery whose payment never came is a delivered-and-unpaid order
/// for the till to settle, not a debt of the courier.
///
/// Null for anything that is not a delivery, so a client can tell "no courier
/// involved" from "the courier owes nothing".
export function courierDue(order: CourierDueSource): Money | null {
  if (order.orderType !== 'DELIVERY') return null;
  if (order.paymentMethod === 'CARD') return ZERO;
  const due = round2(money(order.total).sub(order.deliveryFee ?? 0));
  return due.lt(0) ? ZERO : due;
}

/// What is still to take from the courier, given what has been paid.
export function courierDueLeft(order: CourierDueSource): Money | null {
  const due = courierDue(order);
  if (due === null) return null;
  const left = round2(due.sub(order.amountPaid));
  return left.lt(0) ? ZERO : left;
}

/// Whether a delivery is paid for as far as the cafe is concerned: for a cash
/// delivery the courier's share is in; for a CARD delivery the guest's card
/// payment covers the whole total. Always false for anything that is not a
/// delivery — those follow the plain total rule.
///
/// `amountPaid` can be passed separately because the order row's own column
/// may be stale — sync replaces the whole row, and a courier's tap on the
/// server can bring back a copy written before the payment reached it.
export function deliveryPaid(
  order: CourierDueSource,
  amountPaid: Prisma.Decimal.Value = order.amountPaid,
): boolean {
  if (order.orderType !== 'DELIVERY') return false;
  const needed = order.paymentMethod === 'CARD' ? money(order.total) : courierDue(order)!;
  return money(amountPaid).gte(needed);
}

/// Whether the courier has handed a delivery over.
///
/// Read off the delivery row, not the order: the two arrive from the server
/// separately, and the order row is the one a box write can beat — the
/// courier taps Delivered while the box is offline, the cashier takes the
/// courier's money afterwards, and the box's later READY row wins over the
/// server's DELIVERED one on both sides. The delivery row is written only by
/// the courier's side, so it is the one that keeps saying DELIVERED.
///
/// An order with no delivery row is one the cafe delivered without a courier
/// in the system and marked delivered on the server; then the order's own
/// status is all there is.
export function courierDelivered(
  order: { orderStatus: string },
  delivery: { status: string } | null | undefined,
): boolean {
  return delivery ? delivery.status === 'DELIVERED' : order.orderStatus === 'DELIVERED';
}

/// Statuses a delivery can be closed from. CLOSED and CANCELLED are over.
export const CLOSABLE_DELIVERY_STATUSES = [
  'PENDING',
  'OPEN',
  'SENT_TO_KITCHEN',
  'COOKING',
  'READY',
  'SERVED',
  'OUT_FOR_DELIVERY',
  'DELIVERED',
] as const;

/// The courier fields every order response carries, so the till can say
/// "Курьер платит X TMT" without doing the sum itself.
export function withCourierDue<T extends CourierDueSource>(order: T) {
  return {
    ...order,
    courierDue: courierDue(order),
    courierDueLeft: courierDueLeft(order),
  };
}

/// What has really been paid on an order: captured money less refunds.
///
/// Read from the payment rows rather than `orders.amount_paid`, which only the
/// box keeps up to date and which a whole-row sync update can overwrite with
/// an older copy.
export async function paidFromPayments(
  db: Prisma.TransactionClient,
  orderId: string,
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
  return round2(money(captured._sum.amount ?? 0).sub(refunded._sum.amount ?? 0));
}

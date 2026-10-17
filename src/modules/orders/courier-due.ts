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
/// A delivery the guest already paid by card online: the courier pays nothing
/// at pickup. Online card payment is not live yet; this only keeps the rule in
/// one place for when it is.
///
/// Null for anything that is not a delivery, so a client can tell "no courier
/// involved" from "the courier owes nothing".
export function courierDue(order: CourierDueSource): Money | null {
  if (order.orderType !== 'DELIVERY') return null;
  const total = money(order.total);
  if (order.paymentMethod === 'CARD' && money(order.amountPaid).gte(total)) return ZERO;
  const due = round2(total.sub(order.deliveryFee ?? 0));
  return due.lt(0) ? ZERO : due;
}

/// What is still to take from the courier, given what has been paid.
export function courierDueLeft(order: CourierDueSource): Money | null {
  const due = courierDue(order);
  if (due === null) return null;
  const left = round2(due.sub(order.amountPaid));
  return left.lt(0) ? ZERO : left;
}

/// Whether a delivery is paid for as far as the cafe is concerned — the
/// courier's share is in (or the guest paid the lot online). Always false for
/// anything that is not a delivery: those follow the plain total rule.
///
/// `amountPaid` can be passed separately because the order row's own column
/// may be stale — sync replaces the whole row, and a courier's tap on the
/// server can bring back a copy written before the payment reached it.
export function courierHasPaid(
  order: CourierDueSource,
  amountPaid: Prisma.Decimal.Value = order.amountPaid,
): boolean {
  const due = courierDue({ ...order, amountPaid });
  return due !== null && money(amountPaid).gte(due);
}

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

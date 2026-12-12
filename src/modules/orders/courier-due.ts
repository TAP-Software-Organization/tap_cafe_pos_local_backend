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
  /// The order's own choice of whose the delivery fee is
  /// (`orders.delivery_fee_to_cafe`, 12 Dec 2026); null — not set, the
  /// branch's setting decides. Optional so a row read without it still works.
  deliveryFeeToCafe?: boolean | null;
}

/// Whose the delivery fee of this order is (12 Dec 2026): the order's own
/// choice, else `branchFeeToCafe` — its branch's setting
/// (`branches.delivery_fee_to_cafe`), which the caller reads once per branch,
/// not per order. The same rule as `feeToCafe` in the reports' SQL:
/// COALESCE(orders.delivery_fee_to_cafe, branches.delivery_fee_to_cafe, false).
export function effectiveFeeToCafe(
  order: { deliveryFeeToCafe?: boolean | null },
  branchFeeToCafe = false,
): boolean {
  return order.deliveryFeeToCafe ?? branchFeeToCafe;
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
///
/// Where the delivery fee is the cafe's (12 Dec 2026: the order's
/// `deliveryFeeToCafe`, else `branchFeeToCafe` — see effectiveFeeToCafe) the
/// cafe pays its couriers a wage and takes the fee, so the courier hands over
/// the whole total. Otherwise the fee is the courier's, as above. The cloud's
/// `paidAtTill` / `payAtPickup` follow the same rule.
export function courierDue(order: CourierDueSource, branchFeeToCafe = false): Money | null {
  if (order.orderType !== 'DELIVERY') return null;
  if (order.paymentMethod === 'CARD') return ZERO;
  const toCafe = effectiveFeeToCafe(order, branchFeeToCafe);
  const due = round2(money(order.total).sub(toCafe ? 0 : (order.deliveryFee ?? 0)));
  return due.lt(0) ? ZERO : due;
}

/// What is still to take from the courier, given what has been paid.
export function courierDueLeft(order: CourierDueSource, branchFeeToCafe = false): Money | null {
  const due = courierDue(order, branchFeeToCafe);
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
  branchFeeToCafe = false,
): boolean {
  if (order.orderType !== 'DELIVERY') return false;
  const needed = order.paymentMethod === 'CARD' ? money(order.total) : courierDue(order, branchFeeToCafe)!;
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
///
/// `deliveryFeeToCafe` goes out as the effective value (12 Dec 2026): never
/// null on a delivery — an order older than the column reads its branch's
/// setting — so the till shows its switch as it really counts; null on
/// anything that is not a delivery.
export function withCourierDue<T extends CourierDueSource>(order: T, branchFeeToCafe = false) {
  return {
    ...order,
    deliveryFeeToCafe:
      order.orderType === 'DELIVERY' ? effectiveFeeToCafe(order, branchFeeToCafe) : null,
    courierDue: courierDue(order, branchFeeToCafe),
    courierDueLeft: courierDueLeft(order, branchFeeToCafe),
  };
}

/// Whether the branch's setting is needed for this order: a delivery that has
/// no choice of its own (made before the column, or by an old client).
export const needsBranchFeeFlag = (order: { orderType: string; deliveryFeeToCafe?: boolean | null }) =>
  order.orderType === 'DELIVERY' && order.deliveryFeeToCafe == null;

type BranchReader = { branch: Pick<Prisma.TransactionClient['branch'], 'findMany'> };

/// The branches among these that take the delivery fee themselves
/// (`branches.delivery_fee_to_cafe`) — one query for the whole set, however
/// many orders it is asked for. A branch the box does not have counts as
/// false, the default and the rule before the setting existed.
export async function deliveryFeeToCafeOf(
  db: BranchReader,
  branchIds: Iterable<string>,
): Promise<Set<string>> {
  const ids = [...new Set(branchIds)];
  if (!ids.length) return new Set();
  const rows = await db.branch.findMany({
    where: { id: { in: ids }, deliveryFeeToCafe: true },
    select: { id: true },
  });
  return new Set(rows.map((r) => r.id));
}

/// Every branch on this box that takes the delivery fee itself — for a batch
/// of orders whose branches are not at hand (a sync batch, the reconcile).
/// A box holds one branch or a few, so this is one small query.
export async function branchesTakingDeliveryFee(db: BranchReader): Promise<Set<string>> {
  const rows = await db.branch.findMany({ where: { deliveryFeeToCafe: true }, select: { id: true } });
  return new Set(rows.map((r) => r.id));
}

/// The same for one branch.
export async function branchTakesDeliveryFee(db: BranchReader, branchId: string): Promise<boolean> {
  return (await deliveryFeeToCafeOf(db, [branchId])).has(branchId);
}

/// Whose the delivery fee of one order is, effective (effectiveFeeToCafe):
/// false for anything that is not a delivery, the order's own choice when it
/// has one, and only otherwise a lookup of its branch.
export async function orderFeeToCafe(
  db: BranchReader,
  order: { orderType: string; branchId: string; deliveryFeeToCafe?: boolean | null },
): Promise<boolean> {
  if (order.orderType !== 'DELIVERY') return false;
  if (order.deliveryFeeToCafe != null) return order.deliveryFeeToCafe;
  return branchTakesDeliveryFee(db, order.branchId);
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

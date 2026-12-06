import { Prisma } from '@prisma/client';
import { paidFromPayments } from './courier-due';

/// Statuses a later copy from the server may carry without having seen this
/// box's payment. Over a CLOSED order the box closed on payment, none of
/// them is news — it is the server's copy from before the money arrived.
/// CANCELLED is left alone: cancelling is a decision, not a stale copy.
const STALE_OVER_PAID_CLOSE = new Set([
  'PENDING',
  'OPEN',
  'SENT_TO_KITCHEN',
  'COOKING',
  'READY',
  'SERVED',
  'OUT_FOR_DELIVERY',
  'DELIVERED',
]);

/// The money on an order belongs to the box.
///
/// `orders` syncs as a whole row and the later write wins. A courier pays at
/// the till (the box writes amount_paid and paid_at) and taps "Picked up" in
/// the courier app a second later; if the payment has not reached the server
/// yet, the server's row — newer, OUT_FOR_DELIVERY, amount_paid 0 — comes
/// down and wipes the payment off the box. ETA pings do the same.
///
/// So when a server row lands here, the money columns are taken from the box,
/// not from the row:
///  - amount_paid is the sum of this box's payment rows (captured − refunded);
///  - paid_at is the box's own;
///  - an order the box closed on payment stays CLOSED (with its closed_at)
///    when the row coming in carries an earlier, live status.
/// Everything else in the row — the status the courier set, the ETA, the
/// address — is the server's and lands as sent.
///
/// An order with no payment rows here is left exactly as sent: the box has no
/// money of its own on it to protect (a fresh guest order, or a box being
/// provisioned).
export async function keepBoxMoney(
  tx: Prisma.TransactionClient,
  payload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const id = payload['id'];
  if (typeof id !== 'string') return payload;

  const local = await tx.order.findUnique({
    where: { id },
    select: { orderStatus: true, paidAt: true, closedAt: true, closedBy: true },
  });
  if (!local) return payload;
  const payments = await tx.orderPayment.count({ where: { orderId: id } });
  if (payments === 0) return payload;

  const amountPaid = await paidFromPayments(tx, id);
  const kept: Record<string, unknown> = {
    ...payload,
    amount_paid: amountPaid.toNumber(),
    paid_at: local.paidAt ? local.paidAt.toISOString() : null,
  };

  const incomingStatus = payload['order_status'];
  if (
    local.orderStatus === 'CLOSED' &&
    local.paidAt !== null &&
    typeof incomingStatus === 'string' &&
    STALE_OVER_PAID_CLOSE.has(incomingStatus)
  ) {
    kept['order_status'] = 'CLOSED';
    kept['closed_at'] = local.closedAt ? local.closedAt.toISOString() : payload['closed_at'];
    // Кто закрыл — часть того же закрытия: устаревшая копия с сервера его
    // ещё не знает и затёрла бы имя в карточке заказа.
    if (local.closedBy) kept['closed_by'] = local.closedBy;
  }
  return kept;
}

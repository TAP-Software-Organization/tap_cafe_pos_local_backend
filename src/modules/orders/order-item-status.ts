/// The one status a client shows for a line of an order.
///
/// Derived, never stored: the pieces it is built from — accepted, printed,
/// cooked, served, refused — already exist and are each written by a different
/// part of the system. Storing a second copy would give two answers to the
/// same question the first time one of them was updated and the other was not.
export type OrderItemStatus =
  | 'PENDING'
  | 'ACCEPTED'
  | 'SENT'
  | 'COOKING'
  | 'READY'
  | 'SERVED'
  | 'CANCEL_REQUESTED'
  | 'CANCELLED';

export interface OrderItemStatusSource {
  lockedAt: Date | null;
  printedAt: Date | null;
  kitchenStatus: string;
  served: boolean;
  cancelRequestedAt: Date | null;
  cancelledAt: Date | null;
}

/// Most specific fact wins. A refusal outranks everything — a dish the guest
/// sent back is not "served" no matter what the tray said a minute ago.
export function orderItemStatus(item: OrderItemStatusSource): OrderItemStatus {
  if (item.cancelledAt) return 'CANCELLED';
  if (item.cancelRequestedAt) return 'CANCEL_REQUESTED';
  if (item.served) return 'SERVED';
  if (item.kitchenStatus === 'READY') return 'READY';
  if (item.kitchenStatus === 'COOKING') return 'COOKING';
  if (item.printedAt) return 'SENT';
  if (item.lockedAt) return 'ACCEPTED';
  return 'PENDING';
}

/// Whether this line is still part of what the guest owes.
///
/// A refused dish the cashier decided to charge for stays on the bill; one
/// they wrote off does not. Everything else counts.
export function isBillable(item: {
  cancelledAt: Date | null;
  chargeGuest: boolean;
}): boolean {
  return item.cancelledAt === null || item.chargeGuest;
}

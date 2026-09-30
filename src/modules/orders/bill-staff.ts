/// Whose names go on a guest's bill.
///
/// The two roles are not symmetrical. There is always a cashier: somebody
/// pressed the button that printed the paper. A waiter there may not be — and
/// on a delivery there certainly is not. What a delivery order carries in
/// `servedBy` is whoever keyed it in, usually the very cashier printing the
/// bill, so naming them as the waiter would tell the guest that somebody
/// served a table which does not exist.
export interface BillStaffSource {
  orderType: string;
  /// The waiter the order is on, by name. Null when the account has no
  /// display name — staff rows are allowed not to.
  servedByName: string | null;
  /// Whoever asked for the bill.
  billedByName: string | null;
}

export interface BillStaff {
  waiterName: string | null;
  cashierName: string | null;
}

export function billStaff(source: BillStaffSource): BillStaff {
  return {
    // Takeaway keeps its waiter: somebody at the counter took the order and
    // handed the bag over, which is a person a guest can come back and ask
    // for. Only a delivery has nobody in the room.
    waiterName: source.orderType === 'DELIVERY' ? null : source.servedByName,
    cashierName: source.billedByName,
  };
}

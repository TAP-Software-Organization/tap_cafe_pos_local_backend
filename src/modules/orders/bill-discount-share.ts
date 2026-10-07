import { Prisma } from '@prisma/client';
import { round2, ZERO } from '../../common/utils/money';
import { AppliedPromotion } from '../promotions/promotion-engine';

/// How much of an order's discount belongs on a bill for part of it.
///
/// A discount is not a property of the order's total — it is money taken off
/// particular dishes. Splitting it by each guest's share of the money is only
/// right when the promotion was taken off the order as a whole; do it to a
/// dish promotion and both guests get the wrong figure. A 20%-off drink at 10
/// beside a 50 burger: the drinker's own bill came to 9.67 instead of 8, and
/// the burger's to 48.33 instead of 50. The two still added up to 58, which is
/// why the books balanced and nobody caught it.
export interface BilledLine {
  itemId: string;

  /// Units of that line going on this bill.
  quantity: number;

  /// Units on the order. A line billed in halves carries half its discount.
  lineQuantity: number;
}

export interface BillDiscountInput {
  chosen: BilledLine[];

  /// The promotions as the engine applied them, each with the lines it came
  /// off. Re-evaluated from the order, not read back from the ledger, which
  /// stores only the totals.
  applied: AppliedPromotion[];

  billSubtotal: Prisma.Decimal;
  orderSubtotal: Prisma.Decimal;

  /// What the order actually records as discounted — already capped by the
  /// branch's max-discount guardrail, so it can be less than the promotions
  /// come to. Everything below is scaled to it, and a bill for the whole
  /// order is exactly it.
  orderDiscountTotal: Prisma.Decimal;
}

export function billDiscount(input: BillDiscountInput): Prisma.Decimal {
  const { chosen, applied, billSubtotal, orderSubtotal, orderDiscountTotal } = input;

  const discount = round2(orderDiscountTotal);
  if (discount.lte(0) || billSubtotal.lte(0) || orderSubtotal.lte(0)) return ZERO;
  if (billSubtotal.gte(orderSubtotal)) return discount;

  const moneyShare = billSubtotal.div(orderSubtotal);
  const attributed = applied.reduce<Prisma.Decimal>(
    (sum, a) => sum.add(a.discountAmount),
    ZERO,
  );

  // Nothing to go on — an order discounted by a promotion that no longer
  // evaluates, or a figure that came from somewhere else entirely. Spread it,
  // which is what this did for every bill before.
  if (attributed.lte(0)) return round2(discount.mul(moneyShare));

  const billed = new Map(chosen.map((c) => [c.itemId, c]));
  let raw = ZERO;
  for (const promo of applied) {
    if (promo.byLine.length === 0) {
      // Taken off the order, not off a dish: a share of it is all this bill
      // can fairly be given.
      raw = raw.add(promo.discountAmount.mul(moneyShare));
      continue;
    }
    for (const share of promo.byLine) {
      const line = billed.get(share.itemId);
      if (!line || line.lineQuantity <= 0) continue;
      const part =
        line.quantity >= line.lineQuantity
          ? share.amount
          : share.amount.mul(line.quantity).div(line.lineQuantity);
      raw = raw.add(part);
    }
  }

  // The order's own figure is the authority: scale to it, so two half-bills
  // still add up to the whole and a capped discount stays capped.
  const scaled = round2(raw.mul(discount).div(attributed));
  if (scaled.lte(0)) return ZERO;
  return scaled.gt(billSubtotal) ? round2(billSubtotal) : scaled;
}

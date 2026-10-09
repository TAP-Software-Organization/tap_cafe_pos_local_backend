import { Prisma } from '@prisma/client';
import { AppliedPromotion, PromotionLineShare } from './promotion-engine';

const ZERO = new Prisma.Decimal(0);
const round2 = (d: Prisma.Decimal) => d.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);

/// What each line of an order came down to, summed across every offer that
/// touched it.
///
/// The engine already shares an item-scope promotion out over the lines it
/// came off (`byLine`); this adds those shares up per line so they can be
/// stored with the line and printed beside its price.
///
/// Order-scope promotions are left out on purpose. They are taken off the
/// order as a whole and belong to no dish, so striking a line through for
/// them would charge the arithmetic to a line that never earned it.
///
/// A capped promotion's shares are scaled down proportionally by the engine
/// and rounded per line, which can leave them a cent short of what the
/// promotion actually gave. The shortfall goes to the biggest share — the
/// line that earned most of it — so the lines add up to the order's discount
/// exactly and a guest adding up the paper gets the figure at the bottom.
/// One promotion's shares, rounded, and made to add up to what it actually
/// gave. Both readings below go through this, so the figure stored with a line
/// and the figure printed under it cannot disagree.
function settledShares(promo: AppliedPromotion): PromotionLineShare[] {
  const shares = promo.byLine.map((s) => ({ ...s, amount: round2(s.amount) }));
  if (shares.length === 0) return shares;

  const given = shares.reduce<Prisma.Decimal>((sum, s) => sum.add(s.amount), ZERO);
  const shortfall = round2(promo.discountAmount.sub(given));
  if (!shortfall.isZero()) {
    const biggest = shares.reduce((a, b) => (b.amount.gt(a.amount) ? b : a));
    biggest.amount = round2(biggest.amount.add(shortfall));
  }
  return shares.filter((s) => !s.amount.isZero());
}

export function discountByLine(
  applied: AppliedPromotion[],
): Map<string, Prisma.Decimal> {
  const perLine = new Map<string, Prisma.Decimal>();

  for (const promo of applied) {
    for (const share of settledShares(promo)) {
      perLine.set(
        share.itemId,
        round2((perLine.get(share.itemId) ?? ZERO).add(share.amount)),
      );
    }
  }

  return perLine;
}

/// The same shares, but keeping which offer each one came from — a receipt
/// names them, and two offers on one dish are two lines under it, not one sum
/// a guest cannot account for.
export function offersByLine(
  applied: AppliedPromotion[],
): Map<string, { promotion: AppliedPromotion; amount: Prisma.Decimal }[]> {
  const perLine = new Map<
    string,
    { promotion: AppliedPromotion; amount: Prisma.Decimal }[]
  >();

  for (const promo of applied) {
    for (const share of settledShares(promo)) {
      const rows = perLine.get(share.itemId) ?? [];
      rows.push({ promotion: promo, amount: share.amount });
      perLine.set(share.itemId, rows);
    }
  }

  return perLine;
}

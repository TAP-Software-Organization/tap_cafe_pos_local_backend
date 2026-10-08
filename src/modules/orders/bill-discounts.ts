/// What the money came off for, as lines a guest can read.
///
/// A receipt that says only `Скидка −8.40` tells a guest that something
/// happened to the price and not what. The promotions an order held are
/// already written down with the name they had when they applied
/// (`order_promotions.name_snapshot`), so the paper can say it.
///
/// The arithmetic matters as much as the names. An order's discount is not
/// always the promotions: a cashier can take money off by hand, and that
/// amount is in the total with no promotion behind it. Printing only the named
/// rows would leave a receipt whose lines do not add up to its own total,
/// which is worse than the vague line it replaced.
export interface AppliedPromotion {
  /// The name as it was when it applied, not as it reads today — a promotion
  /// renamed next week must not rewrite a receipt printed this week.
  nameSnapshot: string;
  /// The same name in the other languages, when the promotion had them. This
  /// rule never reads them — whoever is about to show the line picks one and
  /// puts it in `nameSnapshot` — but they travel with the promotion so that
  /// the picking can happen at the last moment, where the language is known.
  nameRuSnapshot?: string | null;
  nameTmSnapshot?: string | null;
  discountAmount: string;
}

export interface DiscountLinesSource {
  /// Every discount on the bill, promotions and anything else, as money.
  discountTotal: string;
  promotions: AppliedPromotion[];
  /// What a line with no promotion behind it is called.
  plainLabel: string;
}

export interface DiscountLine {
  label: string;
  amount: string;
}

export function discountLines(source: DiscountLinesSource): DiscountLine[] {
  const total = round(Number(source.discountTotal) || 0);
  if (total <= 0) return [];

  const named = source.promotions
    .map((p) => ({ label: p.nameSnapshot.trim(), amount: round(Number(p.discountAmount) || 0) }))
    .filter((p) => p.amount > 0 && p.label.length > 0);

  const accounted = round(named.reduce((sum, p) => sum + p.amount, 0));
  const lines: DiscountLine[] = named.map((p) => ({
    label: p.label,
    amount: p.amount.toFixed(2),
  }));

  // Whatever the promotions do not explain. Usually a cashier's own discount;
  // occasionally a rounding difference, which belongs on the paper rather than
  // in a line that silently disagrees with the total.
  const rest = round(total - accounted);
  if (rest > 0) lines.push({ label: source.plainLabel, amount: rest.toFixed(2) });

  // The promotions claim more than the bill took off — a ledger and a total
  // that disagree. Say one honest thing instead of several confident wrong
  // ones, and leave the arithmetic to add up.
  if (rest < 0) return [{ label: source.plainLabel, amount: total.toFixed(2) }];

  return lines;
}

/// Money, to the cent, away from binary floating point's own opinion.
function round(value: number): number {
  return Math.round(value * 100) / 100;
}

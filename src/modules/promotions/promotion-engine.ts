import { Prisma } from '@prisma/client';
import { money, round2, ZERO } from '../../common/utils/money';

// ---------------------------------------------------------------------------
// Pure promotion engine. Given an order's lines, the active promotions, and
// the current time, it decides which promotions apply and how much each one
// discounts — with no database access, so it stays fully unit-testable.
//
// Rules (agreed design):
//   - Auto-applied: every eligible promotion is considered, no cashier input.
//   - Eligibility gates: active window (date / ISO weekday / time-of-day with
//     overnight wrap), minimum order amount, global max_uses (from the ledger).
//   - Stacking is sequential:
//       * one order item may receive at most ONE regular discount
//         (PERCENT_OFF / FIXED_OFF / FIXED_PRICE) — the most favourable — PLUS
//         at most one BUY_X_GET_Y reward, applied on the already-reduced price;
//       * ORDER-scope promotions all stack, applied on the running subtotal
//         after item-level discounts.
//   - is_exclusive: if an exclusive promotion actually discounts the order, it
//     applies alone (highest-discount exclusive wins); nothing stacks with it.
//   - The total discount can never drive the order below zero.
// ---------------------------------------------------------------------------

export type PromoType = 'PERCENT_OFF' | 'FIXED_OFF' | 'FIXED_PRICE' | 'BUY_X_GET_Y';
export type PromoScope = 'ORDER' | 'ITEMS';
export type PromoTargetRole = 'APPLIES' | 'BUY' | 'GET';

export interface PromoLine {
  itemId: string;
  itemType: 'DISH' | 'COMBO';
  dishId: string | null;
  comboId: string | null;
  categoryIds: Set<string>;
  unitPrice: Prisma.Decimal;
  quantity: number;
}

export interface PromoTarget {
  role: PromoTargetRole;
  dishId: string | null;
  categoryId: string | null;
  comboId: string | null;
  quantity: number;
  discountPercent: Prisma.Decimal | null;
}

export interface EnginePromotion {
  id: string;
  nameEn: string;
  type: PromoType;
  scope: PromoScope;
  percent: Prisma.Decimal | null;
  amount: Prisma.Decimal | null;
  maxDiscountAmount: Prisma.Decimal | null;
  maxRewardSets: number | null;
  startsAt: Date | null;
  endsAt: Date | null;
  daysOfWeek: number[];
  timeFromMinutes: number | null;
  timeToMinutes: number | null;
  minOrderAmount: Prisma.Decimal | null;
  maxUses: number | null;
  priority: number;
  isExclusive: boolean;
  targets: PromoTarget[];
}

/// How much of one promotion's discount landed on one order line.
export interface PromotionLineShare {
  itemId: string;
  amount: Prisma.Decimal;
}

export interface AppliedPromotion {
  promotionId: string;
  nameSnapshot: string;
  typeSnapshot: PromoType;
  discountAmount: Prisma.Decimal;

  /// The lines this promotion's money came off, and how much from each.
  ///
  /// Empty for an order-scope promotion: it is taken off the order as a
  /// whole and belongs to no dish, so a part-bill can only be given a share
  /// of it. For everything else this is what lets a guest paying for his own
  /// dish take that dish's discount with him.
  byLine: PromotionLineShare[];
}

export interface EngineInput {
  now: Date;
  subtotal: Prisma.Decimal;
  lines: PromoLine[];
  promotions: EnginePromotion[];
  /// Uses already recorded on OTHER orders — for the global max_uses gate.
  usageByPromotion: Map<string, number>;
}

// Internal working copy of a line, carrying the discounts assigned to it.
interface WLine {
  base: PromoLine;
  lineTotal: Prisma.Decimal;
  regularDiscount: Prisma.Decimal;
  regularPromoId: string | null;
  bxgyUnitsUsed: number;
}

export function computeAppliedPromotions(input: EngineInput): AppliedPromotion[] {
  const { now, subtotal, promotions, usageByPromotion } = input;

  const eligible = promotions.filter((p) =>
    passesGates(p, now, subtotal, usageByPromotion.get(p.id) ?? 0),
  );
  if (eligible.length === 0) return [];

  // Exclusivity: pick the exclusive promo that actually yields the biggest
  // discount and apply it alone. If no exclusive discounts anything, fall
  // through to normal stacking of the non-exclusive promos.
  const exclusives = eligible.filter((p) => p.isExclusive);
  if (exclusives.length > 0) {
    let best: { applied: AppliedPromotion[]; total: Prisma.Decimal } | null = null;
    for (const ex of exclusives) {
      const result = runPipeline([ex], input.lines, subtotal);
      if (result.total.gt(0) && (!best || result.total.gt(best.total))) {
        best = result;
      }
    }
    if (best) return best.applied;
  }

  const nonExclusive = eligible.filter((p) => !p.isExclusive);
  return runPipeline(nonExclusive, input.lines, subtotal).applied;
}

// ---------------------------------------------------------------------------
// Core pipeline: apply a chosen set of promotions to a fresh copy of the lines.
// ---------------------------------------------------------------------------

function runPipeline(
  promos: EnginePromotion[],
  baseLines: PromoLine[],
  subtotal: Prisma.Decimal,
): { applied: AppliedPromotion[]; total: Prisma.Decimal } {
  const lines: WLine[] = baseLines.map((base) => ({
    base,
    lineTotal: round2(base.unitPrice.mul(base.quantity)),
    regularDiscount: ZERO,
    regularPromoId: null,
    bxgyUnitsUsed: 0,
  }));

  const ledger = new Map<string, AppliedPromotion>();
  // Which lines a promotion took its money off. Empty for an order-scope
  // promotion, which is taken off the order and belongs to no dish in
  // particular — the one case where spreading it across the bill is right.
  const addToLedger = (
    p: EnginePromotion,
    amount: Prisma.Decimal,
    byLine: PromotionLineShare[] = [],
  ) => {
    if (amount.lte(0)) return;
    const existing = ledger.get(p.id);
    if (existing) {
      existing.discountAmount = round2(existing.discountAmount.add(amount));
      existing.byLine = mergeShares(existing.byLine, byLine);
    } else {
      ledger.set(p.id, {
        promotionId: p.id,
        nameSnapshot: p.nameEn,
        typeSnapshot: p.type,
        discountAmount: round2(amount),
        byLine: mergeShares([], byLine),
      });
    }
  };

  applyRegularItemPromos(promos, lines, addToLedger);
  applyBuyXGetYPromos(promos, lines, addToLedger);

  // Everything discounted at the item level so far — order-level promos stack
  // on the subtotal that remains after it (sequential stacking).
  const itemLevelDiscount = round2(
    [...ledger.values()].reduce<Prisma.Decimal>((s, a) => s.add(a.discountAmount), ZERO),
  );
  applyOrderPromos(promos, subtotal.sub(itemLevelDiscount), addToLedger);

  const applied = [...ledger.values()];
  const total = round2(applied.reduce<Prisma.Decimal>((s, a) => s.add(a.discountAmount), ZERO));
  return { applied, total };
}

// Phase 1 — item-level regular promos. Each line keeps only its single best
// (largest) regular discount; ties break on higher priority.
function applyRegularItemPromos(
  promos: EnginePromotion[],
  lines: WLine[],
  addToLedger: (
    p: EnginePromotion,
    amount: Prisma.Decimal,
    byLine?: PromotionLineShare[],
  ) => void,
): void {
  const regulars = promos.filter(
    (p) => p.scope === 'ITEMS' && p.type !== 'BUY_X_GET_Y',
  );
  if (regulars.length === 0) return;

  for (const line of lines) {
    let bestPromo: EnginePromotion | null = null;
    let bestDiscount = ZERO;
    for (const promo of regulars) {
      if (!promoMatchesLine(promo, line.base)) continue;
      const d = regularLineDiscount(promo, line);
      if (d.gt(bestDiscount) || (d.eq(bestDiscount) && d.gt(0) && bestPromo && promo.priority > bestPromo.priority)) {
        bestDiscount = d;
        bestPromo = promo;
      }
    }
    if (bestPromo && bestDiscount.gt(0)) {
      line.regularDiscount = bestDiscount;
      line.regularPromoId = bestPromo.id;
    }
  }

  // Aggregate per promo, then apply each promo's max_discount_amount cap by
  // scaling its lines down proportionally so post-cap unit prices stay coherent
  // for the buy_x_get_y phase that reads them next.
  for (const promo of regulars) {
    const owned = lines.filter((l) => l.regularPromoId === promo.id);
    if (owned.length === 0) continue;
    let total = round2(owned.reduce<Prisma.Decimal>((s, l) => s.add(l.regularDiscount), ZERO));
    if (promo.maxDiscountAmount && total.gt(promo.maxDiscountAmount)) {
      const factor = promo.maxDiscountAmount.div(total);
      for (const l of owned) l.regularDiscount = round2(l.regularDiscount.mul(factor));
      total = promo.maxDiscountAmount;
    }
    addToLedger(
      promo,
      total,
      owned.map((l) => ({ itemId: l.base.itemId, amount: l.regularDiscount })),
    );
  }
}

// Phase 2 — buy_x_get_y. Reward sets repeat per full BUY set (capped by
// max_reward_sets and by GET items actually present). The cheapest matching
// GET units are discounted first, on top of any regular discount already on
// that line (sequential stacking). A GET unit gets at most one bxgy reward.
function applyBuyXGetYPromos(
  promos: EnginePromotion[],
  lines: WLine[],
  addToLedger: (
    p: EnginePromotion,
    amount: Prisma.Decimal,
    byLine?: PromotionLineShare[],
  ) => void,
): void {
  const bxgy = promos
    .filter((p) => p.type === 'BUY_X_GET_Y')
    .sort((a, b) => b.priority - a.priority);

  for (const promo of bxgy) {
    const buyTargets = promo.targets.filter((t) => t.role === 'BUY');
    const getTargets = promo.targets.filter((t) => t.role === 'GET');
    if (buyTargets.length === 0 || getTargets.length === 0) continue;

    // Reward sets = min over BUY targets of floor(matching units / required).
    let sets = Number.POSITIVE_INFINITY;
    for (const bt of buyTargets) {
      const required = Math.max(1, bt.quantity);
      const units = lines
        .filter((l) => targetMatchesLine(bt, l.base))
        .reduce((s, l) => s + l.base.quantity, 0);
      sets = Math.min(sets, Math.floor(units / required));
    }
    if (!Number.isFinite(sets) || sets <= 0) continue;
    if (promo.maxRewardSets != null) sets = Math.min(sets, promo.maxRewardSets);
    if (sets <= 0) continue;

    let promoDiscount = ZERO;
    const rewarded: PromotionLineShare[] = [];
    for (const gt of getTargets) {
      const rewardUnits = sets * Math.max(1, gt.quantity);
      const pct = gt.discountPercent ?? money(100);

      // Expand candidate GET units (not already bxgy-discounted) and take the
      // cheapest ones — effective price is after the line's regular discount.
      const candidates: { line: WLine; effPrice: Prisma.Decimal }[] = [];
      for (const line of lines) {
        if (!targetMatchesLine(gt, line.base)) continue;
        const free = line.base.quantity - line.bxgyUnitsUsed;
        if (free <= 0) continue;
        const regularPerUnit = line.regularDiscount.div(line.base.quantity);
        const effPrice = line.base.unitPrice.sub(regularPerUnit);
        for (let i = 0; i < free; i++) candidates.push({ line, effPrice });
      }
      candidates.sort((a, b) => (a.effPrice.gt(b.effPrice) ? 1 : a.effPrice.lt(b.effPrice) ? -1 : 0));

      const take = Math.min(rewardUnits, candidates.length);
      for (let i = 0; i < take; i++) {
        const { line, effPrice } = candidates[i];
        const unitDiscount = round2(effPrice.mul(pct).div(100));
        promoDiscount = promoDiscount.add(unitDiscount);
        rewarded.push({ itemId: line.base.itemId, amount: unitDiscount });
        line.bxgyUnitsUsed += 1;
      }
    }
    addToLedger(promo, round2(promoDiscount), rewarded);
  }
}

// Phase 3 — order-level promos, stacked sequentially on the running subtotal
// left after all item-level discounts.
function applyOrderPromos(
  promos: EnginePromotion[],
  remainingSubtotal: Prisma.Decimal,
  addToLedger: (p: EnginePromotion, amount: Prisma.Decimal) => void,
): void {
  const orderPromos = promos
    .filter((p) => p.scope === 'ORDER')
    .sort((a, b) => b.priority - a.priority);
  if (orderPromos.length === 0) return;

  let running = round2(remainingSubtotal);

  for (const promo of orderPromos) {
    if (running.lte(0)) break;
    let d: Prisma.Decimal;
    if (promo.type === 'PERCENT_OFF' && promo.percent) {
      d = round2(running.mul(promo.percent).div(100));
      if (promo.maxDiscountAmount && d.gt(promo.maxDiscountAmount)) d = promo.maxDiscountAmount;
    } else if (promo.type === 'FIXED_OFF' && promo.amount) {
      d = promo.amount.gt(running) ? running : promo.amount;
    } else {
      continue;
    }
    if (d.gt(running)) d = running;
    running = round2(running.sub(d));
    addToLedger(promo, d);
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function regularLineDiscount(promo: EnginePromotion, line: WLine): Prisma.Decimal {
  switch (promo.type) {
    case 'PERCENT_OFF':
      return promo.percent ? round2(line.lineTotal.mul(promo.percent).div(100)) : ZERO;
    case 'FIXED_OFF':
      return promo.amount ? (promo.amount.gt(line.lineTotal) ? line.lineTotal : round2(promo.amount)) : ZERO;
    case 'FIXED_PRICE': {
      if (!promo.amount) return ZERO;
      const perUnit = line.base.unitPrice.sub(promo.amount);
      if (perUnit.lte(0)) return ZERO;
      return round2(perUnit.mul(line.base.quantity));
    }
    default:
      return ZERO;
  }
}

/// Sums shares per line, dropping the ones that came to nothing.
function mergeShares(
  into: PromotionLineShare[],
  more: PromotionLineShare[],
): PromotionLineShare[] {
  const byItem = new Map<string, Prisma.Decimal>();
  for (const share of [...into, ...more]) {
    if (share.amount.lte(0)) continue;
    byItem.set(share.itemId, (byItem.get(share.itemId) ?? ZERO).add(share.amount));
  }
  return [...byItem].map(([itemId, amount]) => ({ itemId, amount: round2(amount) }));
}

function promoMatchesLine(promo: EnginePromotion, line: PromoLine): boolean {
  return promo.targets.some((t) => t.role === 'APPLIES' && targetMatchesLine(t, line));
}

function targetMatchesLine(t: PromoTarget, line: PromoLine): boolean {
  if (t.dishId) return line.itemType === 'DISH' && line.dishId === t.dishId;
  if (t.categoryId) return line.categoryIds.has(t.categoryId);
  if (t.comboId) return line.itemType === 'COMBO' && line.comboId === t.comboId;
  return false;
}

function passesGates(
  p: EnginePromotion,
  now: Date,
  subtotal: Prisma.Decimal,
  uses: number,
): boolean {
  if (p.startsAt && now < p.startsAt) return false;
  if (p.endsAt && now > p.endsAt) return false;

  if (p.daysOfWeek.length > 0) {
    const iso = ((now.getDay() + 6) % 7) + 1; // JS 0=Sun -> ISO 1=Mon..7=Sun
    if (!p.daysOfWeek.includes(iso)) return false;
  }

  if (p.timeFromMinutes != null && p.timeToMinutes != null) {
    const nowMin = now.getHours() * 60 + now.getMinutes();
    const from = p.timeFromMinutes;
    const to = p.timeToMinutes;
    const within = from <= to ? nowMin >= from && nowMin <= to : nowMin >= from || nowMin <= to;
    if (!within) return false;
  }

  if (p.minOrderAmount && subtotal.lt(p.minOrderAmount)) return false;
  if (p.maxUses != null && uses >= p.maxUses) return false;

  return true;
}

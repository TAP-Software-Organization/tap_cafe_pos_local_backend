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
  /// The branch's other languages, when this promotion has them. Carried
  /// through so the bill can be printed in the language it is read in.
  nameRu?: string | null;
  nameTm?: string | null;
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
  /// The name as it was when it applied — English, which every promotion has.
  nameSnapshot: string;
  /// The same, in the languages this promotion had at that moment. Null when
  /// it had none, and then the bill prints the English one rather than a
  /// blank line.
  nameRuSnapshot: string | null;
  nameTmSnapshot: string | null;
  typeSnapshot: PromoType;
  discountAmount: Prisma.Decimal;

  /// Whether this promotion gave all it was allowed to and was held there.
  ///
  /// It changes what a bill can honestly say: a capped promotion is no
  /// longer "20% off these dishes", it is "20% off, up to 30" — and the
  /// per-line prices stop adding up to the figure at the bottom, so a screen
  /// showing both has to stop striking the line prices through.
  capped: boolean;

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
    capped = false,
  ) => {
    if (amount.lte(0)) return;
    const existing = ledger.get(p.id);
    if (existing) {
      existing.discountAmount = round2(existing.discountAmount.add(amount));
      existing.byLine = mergeShares(existing.byLine, byLine);
      existing.capped = existing.capped || capped;
    } else {
      ledger.set(p.id, {
        promotionId: p.id,
        nameSnapshot: p.nameEn,
        nameRuSnapshot: p.nameRu ?? null,
        nameTmSnapshot: p.nameTm ?? null,
        typeSnapshot: p.type,
        discountAmount: round2(amount),
        capped,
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
    capped?: boolean,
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
    let capped = false;
    if (promo.maxDiscountAmount && total.gt(promo.maxDiscountAmount)) {
      const factor = promo.maxDiscountAmount.div(total);
      for (const l of owned) l.regularDiscount = round2(l.regularDiscount.mul(factor));
      total = promo.maxDiscountAmount;
      capped = true;
    }
    addToLedger(
      promo,
      total,
      owned.map((l) => ({ itemId: l.base.itemId, amount: l.regularDiscount })),
      capped,
    );
  }
}

// Phase 2 — buy_x_get_y. A set is bought and then rewarded: the units that
// earn the reward are spent earning it and cannot be the reward as well.
//
// That is the whole of the fix this function once needed. It used to count
// sets as floor(units / required) and then hand the reward out of the same
// units, so "buy 2 get 1" gave a free one to a guest holding two — the cafe
// paid for every third smoothie out of its own pocket, and four in the
// basket cost the price of two. It only showed when the buying dish and the
// rewarded dish were the same, which is the commonest way the offer is
// written.
//
// Sets are allocated greedily, one at a time, and a set is only taken when
// every BUY target and the reward can all be satisfied from units nothing
// else has claimed. Buying units are taken dearest-first and rewards
// cheapest-first, so the guest keeps the better end of it.
function applyBuyXGetYPromos(
  promos: EnginePromotion[],
  lines: WLine[],
  addToLedger: (
    p: EnginePromotion,
    amount: Prisma.Decimal,
    byLine?: PromotionLineShare[],
    capped?: boolean,
  ) => void,
): void {
  const bxgy = promos
    .filter((p) => p.type === 'BUY_X_GET_Y')
    .sort((a, b) => b.priority - a.priority);

  for (const promo of bxgy) {
    const buyTargets = promo.targets.filter((t) => t.role === 'BUY');
    const getTargets = promo.targets.filter((t) => t.role === 'GET');
    if (buyTargets.length === 0 || getTargets.length === 0) continue;

    // Units of each line still free to be claimed by this promotion.
    const free = new Map<WLine, number>(
      lines.map((l) => [l, l.base.quantity - l.bxgyUnitsUsed]),
    );
    const effective = (l: WLine) =>
      l.base.unitPrice.sub(l.regularDiscount.div(l.base.quantity));

    /// Takes `count` units matching `target`, dearest or cheapest first.
    /// Returns the units taken, or null when there are not enough — in which
    /// case nothing is taken at all.
    const claim = (
      target: PromoTarget,
      count: number,
      cheapestFirst: boolean,
    ): { line: WLine; price: Prisma.Decimal }[] | null => {
      const pool: { line: WLine; price: Prisma.Decimal }[] = [];
      for (const line of lines) {
        if (!targetMatchesLine(target, line.base)) continue;
        const price = effective(line);
        for (let i = 0; i < (free.get(line) ?? 0); i++) pool.push({ line, price });
      }
      pool.sort((a, b) =>
        a.price.gt(b.price) ? 1 : a.price.lt(b.price) ? -1 : 0,
      );
      if (!cheapestFirst) pool.reverse();
      if (pool.length < count) return null;
      return pool.slice(0, count);
    };

    let sets = 0;
    let promoDiscount = ZERO;
    const rewarded: PromotionLineShare[] = [];
    const maxSets = promo.maxRewardSets ?? Number.POSITIVE_INFINITY;

    while (sets < maxSets) {
      const taken: { line: WLine; price: Prisma.Decimal }[] = [];
      let possible = true;

      for (const bt of buyTargets) {
        const units = claim(bt, Math.max(1, bt.quantity), false);
        if (!units) {
          possible = false;
          break;
        }
        for (const u of units) {
          free.set(u.line, (free.get(u.line) ?? 0) - 1);
          taken.push(u);
        }
      }

      const rewards: { line: WLine; price: Prisma.Decimal; pct: Prisma.Decimal }[] = [];
      if (possible) {
        for (const gt of getTargets) {
          const units = claim(gt, Math.max(1, gt.quantity), true);
          if (!units) {
            possible = false;
            break;
          }
          const pct = gt.discountPercent ?? money(100);
          for (const u of units) {
            free.set(u.line, (free.get(u.line) ?? 0) - 1);
            taken.push(u);
            rewards.push({ ...u, pct });
          }
        }
      }

      if (!possible) {
        // Put back everything this half-made set claimed.
        for (const u of taken) free.set(u.line, (free.get(u.line) ?? 0) + 1);
        break;
      }

      for (const r of rewards) {
        const unitDiscount = round2(r.price.mul(r.pct).div(100));
        promoDiscount = promoDiscount.add(unitDiscount);
        rewarded.push({ itemId: r.line.base.itemId, amount: unitDiscount });
        r.line.bxgyUnitsUsed += 1;
      }
      sets += 1;
    }

    addToLedger(
      promo,
      round2(promoDiscount),
      rewarded,
      promo.maxRewardSets != null && sets >= promo.maxRewardSets,
    );
  }
}

// Phase 3 — order-level promos, stacked sequentially on the running subtotal
// left after all item-level discounts.
function applyOrderPromos(
  promos: EnginePromotion[],
  remainingSubtotal: Prisma.Decimal,
  addToLedger: (
    p: EnginePromotion,
    amount: Prisma.Decimal,
    byLine?: PromotionLineShare[],
    capped?: boolean,
  ) => void,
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

// ---------------------------------------------------------------------------
// What has NOT applied yet, and what it would take.
// ---------------------------------------------------------------------------

/// A promotion the basket is close to, and how close.
///
/// The till and the guest tablet can both only say what did apply, which
/// leaves the commonest promotion in a cafe — "25 off from 200" — invisible
/// to the guest it was written for: nothing on screen says they are 36 short
/// of it. Same for a buy-two-get-one with two in the basket.
export interface UnmetPromotion {
  promotionId: string;
  nameSnapshot: string;
  nameRuSnapshot: string | null;
  nameTmSnapshot: string | null;
  typeSnapshot: PromoType;

  /// Money still needed before it applies at all, and the figure it is
  /// measured against. Null when money is not what is missing.
  shortfallAmount: Prisma.Decimal | null;
  minOrderAmount: Prisma.Decimal | null;

  /// Units of a qualifying dish still needed before the next reward, and how
  /// many that reward is. Null when quantity is not what is missing.
  shortfallUnits: number | null;
  rewardUnits: number | null;

  /// The dish to add, when the offer names one. A screen can then offer to
  /// add it rather than leaving the guest to find it: "add one more" is only
  /// useful advice if you know one more of what.
  ///
  /// Null when the offer names a category instead — then the choice is the
  /// guest's, and a button would be making it for them.
  addDishId: string | null;
}

/// Promotions within reach of this basket.
///
/// Deliberately only what the guest can do something about. A promotion
/// outside its hours, past its end date or out of uses is not "nearly" —
/// adding a dish will not bring it back, and saying so would be a tease.
export function unmetPromotions(input: EngineInput): UnmetPromotion[] {
  const { now, subtotal, promotions, usageByPromotion, lines } = input;
  const out: UnmetPromotion[] = [];

  for (const p of promotions) {
    // Everything except the two gates a basket can actually move.
    if (p.startsAt && now < p.startsAt) continue;
    if (p.endsAt && now > p.endsAt) continue;
    if (p.daysOfWeek.length > 0) {
      const iso = ((now.getDay() + 6) % 7) + 1;
      if (!p.daysOfWeek.includes(iso)) continue;
    }
    if (p.timeFromMinutes != null && p.timeToMinutes != null) {
      const nowMin = now.getHours() * 60 + now.getMinutes();
      const from = p.timeFromMinutes;
      const to = p.timeToMinutes;
      const within =
        from <= to ? nowMin >= from && nowMin <= to : nowMin >= from || nowMin <= to;
      if (!within) continue;
    }
    if (p.maxUses != null && (usageByPromotion.get(p.id) ?? 0) >= p.maxUses) continue;

    const short = p.minOrderAmount && subtotal.lt(p.minOrderAmount)
      ? round2(p.minOrderAmount.sub(subtotal))
      : null;

    if (p.type === 'BUY_X_GET_Y') {
      // Money first: a buy-two-get-one with a minimum is short of the
      // minimum, whatever the count says.
      if (short) {
        out.push(unmet(p, short, null, null));
        continue;
      }
      const units = buyUnitsShort(p, lines);
      if (units) {
        out.push(unmet(p, null, units.missing, units.reward, units.addDishId));
      }
      continue;
    }

    if (!short) continue;
    // An item promotion nothing in the basket qualifies for is not within
    // reach by adding money — the guest would have to add the right dish,
    // which the dish's own card already says.
    if (p.scope === 'ITEMS' && !lines.some((l) => promoMatchesLine(p, l))) continue;
    out.push(unmet(p, short, null, null));
  }

  return out;
}

function unmet(
  p: EnginePromotion,
  shortfallAmount: Prisma.Decimal | null,
  shortfallUnits: number | null,
  rewardUnits: number | null,
  addDishId: string | null = null,
): UnmetPromotion {
  return {
    promotionId: p.id,
    nameSnapshot: p.nameEn,
    nameRuSnapshot: p.nameRu ?? null,
    nameTmSnapshot: p.nameTm ?? null,
    typeSnapshot: p.type,
    shortfallAmount,
    minOrderAmount: p.minOrderAmount,
    shortfallUnits,
    rewardUnits,
    addDishId,
  };
}

/// How many more units until the next reward, and how big that reward is.
///
/// Counts the way the discount is actually allocated: a set costs the units
/// that buy it plus the units it gives away, so "buy 2 get 1" on one dish
/// takes three. Null when the basket holds none of the buying dish — a guest
/// who has not started is not nearly there, and the dish's own card is where
/// that offer belongs — or when the promotion has given out every set it
/// allows.
function buyUnitsShort(
  promo: EnginePromotion,
  lines: PromoLine[],
): { missing: number; reward: number; addDishId: string | null } | null {
  const buyTargets = promo.targets.filter((t) => t.role === 'BUY');
  const getTargets = promo.targets.filter((t) => t.role === 'GET');
  if (buyTargets.length === 0 || getTargets.length === 0) return null;

  const unitsFor = (t: PromoTarget) =>
    lines.filter((l) => targetMatchesLine(t, l)).reduce((sum, l) => sum + l.quantity, 0);

  // Two targets draw on the same units when they name the same dish or the
  // same category — "buy two smoothies, get a smoothie" — and on different
  // ones when they do not: "buy two coffees, get a cake".
  const sharesPool = (a: PromoTarget, b: PromoTarget) =>
    (a.dishId != null && a.dishId === b.dishId) ||
    (a.categoryId != null && a.categoryId === b.categoryId) ||
    (a.comboId != null && a.comboId === b.comboId);

  let sets = Number.POSITIVE_INFINITY;
  let started = false;
  const perTarget: { need: number; units: number; target: PromoTarget }[] = [];

  for (const bt of buyTargets) {
    const shared = getTargets
      .filter((gt) => sharesPool(bt, gt))
      .reduce((sum, gt) => sum + Math.max(1, gt.quantity), 0);
    const need = Math.max(1, bt.quantity) + shared;
    const units = unitsFor(bt);
    if (units > 0) started = true;
    perTarget.push({ need, units, target: bt });
    sets = Math.min(sets, Math.floor(units / need));
  }

  // A reward drawn from its own pool gates the set as surely as the buying
  // does: two coffees earn nothing while there is no cake to give away.
  for (const gt of getTargets) {
    if (buyTargets.some((bt) => sharesPool(bt, gt))) continue;
    sets = Math.min(sets, Math.floor(unitsFor(gt) / Math.max(1, gt.quantity)));
  }

  if (!started || !Number.isFinite(sets)) return null;
  if (promo.maxRewardSets != null && sets >= promo.maxRewardSets) return null;

  let missing = 0;
  let addDishId: string | null = null;
  for (const { need, units, target } of perTarget) {
    const short = need * (sets + 1) - units;
    if (short > missing) {
      missing = short;
      addDishId = target.dishId;
    }
  }

  // The buying is done and the reward itself is what is absent: "add a cake,
  // it is free".
  if (missing <= 0) {
    for (const gt of getTargets) {
      if (buyTargets.some((bt) => sharesPool(bt, gt))) continue;
      const short = Math.max(1, gt.quantity) * (sets + 1) - unitsFor(gt);
      if (short > missing) {
        missing = short;
        addDishId = gt.dishId;
      }
    }
  }
  if (missing <= 0) return null;

  const reward = getTargets.reduce((sum, gt) => sum + Math.max(1, gt.quantity), 0);
  return { missing, reward, addDishId };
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

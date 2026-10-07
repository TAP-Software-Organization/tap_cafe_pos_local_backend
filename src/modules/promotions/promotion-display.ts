import { Prisma } from '@prisma/client';
import { money, round2 } from '../../common/utils/money';

// Lightweight, read-only promotion projections for the menu catalog: enough to
// paint a discount badge on a dish card and list buy_x_get_y offers under a
// category. This is display-only — the authoritative discount is still the
// order engine's. min_order_amount / max_uses aren't checked here (there's no
// order yet), only the active schedule (date / weekday / time-of-day).

export interface DisplayPromo {
  id: string;
  nameEn: string;
  nameRu: string | null;
  nameTm: string | null;
  type: string;
  scope: string;
  percent: Prisma.Decimal | null;
  amount: Prisma.Decimal | null;
  /// The cap and the floor, so a category card can say "up to 30 off" and
  /// "from 200" rather than promising a guest something with conditions it
  /// cannot see.
  maxDiscountAmount: Prisma.Decimal | null;
  minOrderAmount: Prisma.Decimal | null;
  startsAt: Date | null;
  endsAt: Date | null;
  daysOfWeek: number[];
  timeFromMinutes: number | null;
  timeToMinutes: number | null;
  targets: {
    role: string;
    dishId: string | null;
    categoryId: string | null;
    comboId: string | null;
    quantity: number;
    discountPercent: Prisma.Decimal | null;
  }[];
}

export interface NamedRef {
  nameEn: string;
  nameRu: string | null;
  nameTm: string | null;
}

export interface BxgyLine {
  quantity: number;
  /// GET lines only: 100 = free, 50 = half price. Absent on BUY lines.
  discountPercent?: number;
  nameEn: string;
  nameRu: string | null;
  nameTm: string | null;
}

export interface BxgyDisplay {
  id: string;
  type: string;
  nameEn: string;
  nameRu: string | null;
  nameTm: string | null;
  buy: BxgyLine[];
  get: BxgyLine[];
}

/// Projects the active buy_x_get_y promotions into a "buy these → get those"
/// shape with resolved target names, for a dedicated Promotions tab.
export function bxgyDisplays(
  promos: DisplayPromo[],
  resolve: (t: DisplayPromo['targets'][number]) => NamedRef | null,
): BxgyDisplay[] {
  const line = (t: DisplayPromo['targets'][number], withDiscount: boolean): BxgyLine => {
    const ref = resolve(t);
    return {
      quantity: t.quantity,
      ...(withDiscount && t.discountPercent != null
        ? { discountPercent: Number(t.discountPercent) }
        : {}),
      nameEn: ref?.nameEn ?? '',
      nameRu: ref?.nameRu ?? null,
      nameTm: ref?.nameTm ?? null,
    };
  };
  return promos
    .filter((p) => p.type === 'BUY_X_GET_Y')
    .map((p) => ({
      id: p.id,
      type: p.type,
      nameEn: p.nameEn,
      nameRu: p.nameRu,
      nameTm: p.nameTm,
      buy: p.targets.filter((t) => t.role === 'BUY').map((t) => line(t, false)),
      get: p.targets.filter((t) => t.role === 'GET').map((t) => line(t, true)),
    }));
}

export function scheduleActive(p: DisplayPromo, now: Date): boolean {
  if (p.startsAt && now < p.startsAt) return false;
  if (p.endsAt && now > p.endsAt) return false;
  if (p.daysOfWeek.length > 0) {
    const iso = ((now.getDay() + 6) % 7) + 1;
    if (!p.daysOfWeek.includes(iso)) return false;
  }
  if (p.timeFromMinutes != null && p.timeToMinutes != null) {
    const m = now.getHours() * 60 + now.getMinutes();
    const f = p.timeFromMinutes;
    const t = p.timeToMinutes;
    const within = f <= t ? m >= f && m <= t : m >= f || m <= t;
    if (!within) return false;
  }
  return true;
}

function targetMatchesDish(
  t: DisplayPromo['targets'][number],
  dishId: string,
  categoryIds: string[],
): boolean {
  if (t.dishId) return t.dishId === dishId;
  if (t.categoryId) return categoryIds.includes(t.categoryId);
  return false;
}

export interface DishDiscount {
  promoPrice: number;
  discountPercent: number;

  /// Which kind of promotion this is, so a card can say what it actually is
  /// rather than reducing everything to a percentage. "−10 TMT off" and "for
  /// 49 TMT" are different offers and read differently to a guest, even when
  /// they happen to come to the same number today.
  kind: 'PERCENT_OFF' | 'FIXED_OFF' | 'FIXED_PRICE';

  /// The promotion's own numbers, for the badge: the percent for a percent
  /// promotion, the amount taken off for a fixed discount, the price itself
  /// for a fixed price. The one that does not apply is null.
  percent: number | null;
  amountOff: number | null;
  fixedPrice: number | null;

  promoNameEn: string;
  promoNameRu: string | null;
  promoNameTm: string | null;
}

/// A buy-x-get-y offer a dish takes part in — "2 + 1" on the photo.
///
/// Separate from [DishDiscount] because it changes no price: the guest pays
/// full price for the dish in front of them, and the reward only appears
/// once enough of them are in the basket.
export interface DishOffer {
  promotionId: string;
  buyQuantity: number;
  getQuantity: number;
  /// 100 means the reward is free; anything less is a discount on it.
  getDiscountPercent: number;
  nameEn: string;
  nameRu: string | null;
  nameTm: string | null;
}

/// The single most favourable item-level regular promotion for a dish card
/// (percent / fixed-off / fixed-price). Returns null when nothing applies now.
export function bestDishDiscount(
  price: Prisma.Decimal | number,
  dishId: string,
  categoryIds: string[],
  promos: DisplayPromo[],
): DishDiscount | null {
  const base = money(price);
  if (base.lte(0)) return null;

  let best: { perUnit: Prisma.Decimal; promo: DisplayPromo } | null = null;
  for (const p of promos) {
    if (p.scope !== 'ITEMS') continue;
    if (p.type !== 'PERCENT_OFF' && p.type !== 'FIXED_OFF' && p.type !== 'FIXED_PRICE') continue;
    if (!p.targets.some((t) => t.role === 'APPLIES' && targetMatchesDish(t, dishId, categoryIds))) {
      continue;
    }

    let perUnit: Prisma.Decimal;
    if (p.type === 'PERCENT_OFF' && p.percent) {
      perUnit = round2(base.mul(p.percent).div(100));
    } else if (p.type === 'FIXED_OFF' && p.amount) {
      perUnit = money(p.amount).gt(base) ? base : round2(money(p.amount));
    } else if (p.type === 'FIXED_PRICE' && p.amount) {
      const delta = base.sub(p.amount);
      perUnit = delta.lte(0) ? money(0) : round2(delta);
    } else {
      continue;
    }
    if (perUnit.lte(0)) continue;
    if (!best || perUnit.gt(best.perUnit)) best = { perUnit, promo: p };
  }

  if (!best) return null;
  const promo = best.promo;
  return {
    promoPrice: Number(round2(base.sub(best.perUnit))),
    discountPercent: Math.round(Number(best.perUnit.div(base).mul(100))),
    kind: promo.type as DishDiscount['kind'],
    percent: promo.type === 'PERCENT_OFF' && promo.percent ? Number(promo.percent) : null,
    amountOff: promo.type === 'FIXED_OFF' ? Number(round2(best.perUnit)) : null,
    fixedPrice: promo.type === 'FIXED_PRICE' && promo.amount ? Number(promo.amount) : null,
    promoNameEn: promo.nameEn,
    promoNameRu: promo.nameRu,
    promoNameTm: promo.nameTm,
  };
}

/// The buy-x-get-y offer to put on a dish's photo, if any.
///
/// Only an offer the dish can be *bought* towards: a dish that is only the
/// reward of someone else's offer gets no badge, because adding it does
/// nothing on its own.
export function dishOffer(
  dishId: string,
  categoryIds: string[],
  promos: DisplayPromo[],
): DishOffer | null {
  for (const p of promos) {
    if (p.type !== 'BUY_X_GET_Y') continue;
    const buy = p.targets.find(
      (t) => t.role === 'BUY' && targetMatchesDish(t, dishId, categoryIds),
    );
    if (!buy) continue;
    const get = p.targets.find((t) => t.role === 'GET');
    if (!get) continue;
    return {
      promotionId: p.id,
      buyQuantity: Math.max(1, buy.quantity ?? 1),
      getQuantity: Math.max(1, get.quantity ?? 1),
      getDiscountPercent: get.discountPercent == null ? 100 : Number(get.discountPercent),
      nameEn: p.nameEn,
      nameRu: p.nameRu,
      nameTm: p.nameTm,
    };
  }
  return null;
}

/// A promotion that covers a whole category, for the chip on the tab and the
/// line under the section heading.
///
/// A category had no way to say it was on offer at all: the dishes inside it
/// each carried their own badge, and the tab above them said nothing, so a
/// guest scrolling past "Завтраки" could not tell the whole section was 20%
/// off without opening it.
export interface CategoryPromotion {
  id: string;
  kind: string;
  /// Set for the kind it belongs to; the others are null.
  percent: number | null;
  amountOff: number | null;
  fixedPrice: number | null;
  /// Only for buy-x-get-y.
  buyQuantity: number | null;
  getQuantity: number | null;
  /// The most this promotion can take off one order, when it is capped.
  maxDiscountAmount: number | null;
  /// What the order has to come to before it applies at all.
  minOrderAmount: number | null;
  nameEn: string;
  nameRu: string | null;
  nameTm: string | null;
}

/// Every promotion that covers this category as a whole — one that targets
/// the category itself, not one that happens to hit a dish inside it. A
/// promotion on a single dish belongs on that dish's card and nowhere else;
/// putting it on the tab would promise the section something it does not
/// have.
export function categoryPromotions(
  categoryId: string,
  promos: DisplayPromo[],
): CategoryPromotion[] {
  return promos
    .filter((p) => p.targets.some((t) => t.categoryId === categoryId))
    .map((p) => {
      const buy = p.targets.find((t) => t.role === 'BUY');
      const get = p.targets.find((t) => t.role === 'GET');
      return {
        id: p.id,
        kind: p.type,
        percent: p.type === 'PERCENT_OFF' && p.percent ? Number(p.percent) : null,
        amountOff: p.type === 'FIXED_OFF' && p.amount ? Number(p.amount) : null,
        fixedPrice: p.type === 'FIXED_PRICE' && p.amount ? Number(p.amount) : null,
        buyQuantity: buy ? Math.max(1, buy.quantity ?? 1) : null,
        getQuantity: get ? Math.max(1, get.quantity ?? 1) : null,
        maxDiscountAmount:
          p.maxDiscountAmount == null ? null : Number(p.maxDiscountAmount),
        minOrderAmount: p.minOrderAmount == null ? null : Number(p.minOrderAmount),
        nameEn: p.nameEn,
        nameRu: p.nameRu,
        nameTm: p.nameTm,
      };
    });
}

export interface CategoryPromo {
  id: string;
  nameEn: string;
  nameRu: string | null;
  nameTm: string | null;
}

/// buy_x_get_y offers that touch a category — shown as a separate list under
/// the category (after combos). A promo belongs to a category if any of its
/// BUY/GET targets references that category directly or a dish inside it.
export function categoryBxgy(
  categoryId: string,
  dishIdsInCategory: Set<string>,
  promos: DisplayPromo[],
): CategoryPromo[] {
  return promos
    .filter((p) => p.type === 'BUY_X_GET_Y')
    .filter((p) =>
      p.targets.some(
        (t) =>
          (t.categoryId && t.categoryId === categoryId) ||
          (t.dishId && dishIdsInCategory.has(t.dishId)),
      ),
    )
    .map((p) => ({ id: p.id, nameEn: p.nameEn, nameRu: p.nameRu, nameTm: p.nameTm }));
}

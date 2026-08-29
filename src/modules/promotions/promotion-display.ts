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
  promoNameEn: string;
  promoNameRu: string | null;
  promoNameTm: string | null;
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
  return {
    promoPrice: Number(round2(base.sub(best.perUnit))),
    discountPercent: Math.round(Number(best.perUnit.div(base).mul(100))),
    promoNameEn: best.promo.nameEn,
    promoNameRu: best.promo.nameRu,
    promoNameTm: best.promo.nameTm,
  };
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

import { Prisma } from '@prisma/client';

/**
 * Для каких заказов действует строка техкарты (15 дек 2026).
 *
 * Пицца в зале подаётся на тарелке, а с собой и в доставке — в коробке:
 * коробка стоит в карте, но с полки уходит только там. Пустой список —
 * строка действует для всех типов; так читаются и все старые строки (NULL).
 *
 * The same rules live in the cloud (`apps/gateway/src/modules/cafe/recipe-order-types.ts`):
 * what the cabinet shows as a cost and what the till deducts must agree.
 */
export const RECIPE_ORDER_TYPES = ['DINE_IN', 'TAKEAWAY', 'DELIVERY', 'STAFF'] as const;
export type RecipeOrderType = (typeof RECIPE_ORDER_TYPES)[number];

/// Whether an order of this type takes the line off the shelf.
export function appliesTo(line: { orderTypes?: readonly string[] | null }, orderType: string): boolean {
  return !line.orderTypes?.length || line.orderTypes.includes(orderType);
}

/**
 * The types to store for one line. Empty: every type.
 *
 *  - a list: those, in one order whatever order they were ticked in; all of
 *    them is stored as empty, so a kind of order added later is included too;
 *  - null: every type;
 *  - left out (a till or a cabinet older than this): the line keeps what it
 *    had, so saving a quantity there does not undo the choice.
 */
export function resolveOrderTypes(
  incoming: readonly string[] | null | undefined,
  previous: readonly string[] | null | undefined,
): string[] {
  if (incoming === undefined) return [...(previous ?? [])];
  const picked = RECIPE_ORDER_TYPES.filter((t) => incoming?.includes(t));
  return picked.length === RECIPE_ORDER_TYPES.length ? [] : picked;
}

/// The column for a write: left out when empty, so «all types» is one value
/// in the table — NULL — and not two.
export function orderTypesData(types: readonly string[]): { orderTypes?: string[] } {
  return types.length ? { orderTypes: [...types] } : {};
}

/// What one portion costs for each kind of order.
export type CostByOrderType = Record<RecipeOrderType, Prisma.Decimal>;

export function costByOrderType(
  lines: readonly { orderTypes?: readonly string[] | null; cost: Prisma.Decimal }[],
): CostByOrderType {
  const sum = (type: RecipeOrderType) =>
    lines.filter((l) => appliesTo(l, type)).reduce((s, l) => s.add(l.cost), new Prisma.Decimal(0));
  return {
    DINE_IN: sum('DINE_IN'),
    TAKEAWAY: sum('TAKEAWAY'),
    DELIVERY: sum('DELIVERY'),
    STAFF: sum('STAFF'),
  };
}

/**
 * The one number a dish's cost is, where there is room for one: its dearest
 * kind of order. The box adds to a takeaway pizza what the hall never pays,
 * and a food cost that left it out would call a dish healthy that is not.
 */
export function dearestCost(by: CostByOrderType): Prisma.Decimal {
  return Prisma.Decimal.max(...Object.values(by));
}

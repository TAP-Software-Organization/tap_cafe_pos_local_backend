/**
 * Что уходит вместе с удаляемой категорией или папкой (Расул, 24 дек 2026).
 *
 * Правило одно на облако и бокс, поэтому файл лежит в обоих репозиториях
 * слово в слово:
 *  - папка уходит вместе со своими категориями;
 *  - блюдо (комбо), которое показывалось только в уходящем, удаляется;
 *  - блюдо, которое стоит ещё в одной живой категории, остаётся в ней.
 *    Скрытая категория — живая: «скрыть» не значит «удалить».
 */
export interface CategoryItem {
  id: string;
  /** Главная категория, `category_id`. У комбо её нет. */
  primary?: string | null;
  /** Все категории, в которых экран это показывает. */
  categoryIds: string[];
}

export interface KeptItem {
  id: string;
  /** Новая главная категория, если прежняя уходит; иначе `null`. */
  primary: string | null;
}

export interface CategoryDeletePlan {
  /** Сама категория и живые категории внутри неё. */
  categories: string[];
  dishes: string[];
  keptDishes: KeptItem[];
  combos: string[];
  keptCombos: KeptItem[];
}

export function planCategoryDelete(
  id: string,
  live: { id: string; parentCategoryId: string | null }[],
  dishes: CategoryItem[],
  combos: CategoryItem[],
): CategoryDeletePlan {
  const children = live.filter((c) => c.parentCategoryId === id && c.id !== id).map((c) => c.id);
  const doomed = new Set([id, ...children]);
  const staying = new Set(live.map((c) => c.id).filter((c) => !doomed.has(c)));

  const split = (items: CategoryItem[]) => {
    const gone: string[] = [];
    const kept: KeptItem[] = [];
    for (const item of items) {
      const shown = item.categoryIds.some((c) => doomed.has(c));
      const primaryGoes = item.primary != null && doomed.has(item.primary);
      if (!shown && !primaryGoes) continue;
      const rest = item.categoryIds.filter((c) => staying.has(c));
      if (rest.length > 0) kept.push({ id: item.id, primary: primaryGoes ? rest[0] : null });
      else if (shown) gone.push(item.id);
    }
    return { gone, kept };
  };

  const d = split(dishes);
  const c = split(combos);
  return { categories: [...doomed], dishes: d.gone, keptDishes: d.kept, combos: c.gone, keptCombos: c.kept };
}

/** Пустая: внутри нет ни живых категорий, ни блюд, ни комбо. */
export function categoryIsEmpty(plan: CategoryDeletePlan): boolean {
  return (
    plan.categories.length === 1 &&
    plan.dishes.length + plan.keptDishes.length + plan.combos.length + plan.keptCombos.length === 0
  );
}

/**
 * Отказ удалить непустое без спроса: клиент показал «пусто», а там уже нет.
 * Без «: » внутри — касса показывает то, что стоит после последнего двоеточия.
 */
export function categoryNotEmptyMessage(plan: CategoryDeletePlan): string {
  const parts: string[] = [];
  if (plan.categories.length > 1) parts.push(`категорий — ${plan.categories.length - 1}`);
  const dishes = plan.dishes.length + plan.keptDishes.length;
  const combos = plan.combos.length + plan.keptCombos.length;
  if (dishes) parts.push(`блюд — ${dishes}`);
  if (combos) parts.push(`комбо — ${combos}`);
  return `Внутри ещё есть содержимое (${parts.join(', ')}). Обновите меню и подтвердите удаление вместе с ним`;
}

/** `?withContents=` как его видит сервис: да, нет или клиент о нём не знает. */
export function withContentsFlag(raw: string | undefined): boolean | undefined {
  return raw === 'true' ? true : raw === 'false' ? false : undefined;
}

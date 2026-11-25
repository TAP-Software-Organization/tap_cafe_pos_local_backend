import { BadRequestException } from '@nestjs/common';

/**
 * Folders over categories: the rules, in one place.
 *
 * A branch with forty categories needs a shelf above them — «Напитки» holding
 * «Кофе», «Чай», «Лимонады» — and the column for it has been in both schemas
 * since the beginning (`categories.parent_category_id`). Nothing ever wrote
 * to it, so the shape it allows was never pinned down, and the shape it
 * allows is a tree of any depth with dishes hanging off any node. Every
 * screen that drew that would be a tree walker.
 *
 * Two rules keep it a shelf rather than a tree, and they are enforced on
 * both backends because either one can be written to:
 *
 *   1. One level. A folder has no folder above it.
 *   2. A folder holds categories, never dishes.
 *
 * A category is a folder because something is inside it, not because a flag
 * says so — no second entity, nothing to keep in step, and a folder emptied
 * of its categories is an ordinary category again.
 */

/** What the caller already knows about the two rows involved. */
export interface FolderMove {
  /** The category being created or moved. Absent while it is being created. */
  id?: string;
  /** Where it is going. Null or undefined puts it at the top level. */
  parentCategoryId?: string | null;
}

export interface FolderFacts {
  /** The intended parent: does it sit inside another, and does it hold dishes? */
  parentHasParent: boolean;
  parentDishCount: number;
  /** The category being moved: does anything already sit inside it? */
  childCount: number;
}

/**
 * Refuses a move that would make a tree, with the reason a cashier can act
 * on. Pure: the caller reads the two rows, this decides.
 */
export function assertFolderMove(move: FolderMove, facts: FolderFacts): void {
  if (!move.parentCategoryId) return;

  if (move.id && move.id === move.parentCategoryId) {
    throw new BadRequestException('Категория не может лежать сама в себе');
  }
  if (facts.parentHasParent) {
    throw new BadRequestException(
      'Папка уже лежит в другой папке. Папки идут одним уровнем: папка → категория → блюда',
    );
  }
  if (facts.parentDishCount > 0) {
    throw new BadRequestException(
      'В этой категории есть блюда, поэтому она не может стать папкой. ' +
        'Перенесите блюда в другую категорию или выберите пустую',
    );
  }
  if (facts.childCount > 0) {
    throw new BadRequestException(
      'Внутри этой категории уже есть другие — папку нельзя положить в папку',
    );
  }
}

/**
 * Refuses hanging a dish on a folder — the same rule from the other side.
 *
 * Without it rule 2 holds only until someone adds a dish to a category that
 * is already a folder, and then every screen meets the mixed node the rules
 * were written to prevent.
 */
export function assertNotFolders(folderIds: string[]): void {
  if (folderIds.length === 0) return;
  throw new BadRequestException(
    'В папке не может быть блюд: внутри неё лежат другие категории. ' +
      'Выберите категорию внутри папки',
  );
}

/**
 * Имена автоматической папки. Создаётся кодом, а не человеком, поэтому
 * подписана на всех языках сразу: иначе кафе, работающее по-туркменски,
 * увидит в своём меню русское слово.
 */
export const OTHERS_FOLDER = {
  nameEn: 'Other',
  nameRu: 'Другие',
  nameTm: 'Beýlekiler',
  nameTr: 'Diğerleri',
} as const;

/** Категория глазами правила о папках: кто чей и кто из них «Другие». */
export interface FolderRow {
  id: string;
  parentCategoryId: string | null;
  isOthers: boolean;
}

/** Что сделать, чтобы меню отвечало правилу. */
export interface FolderPlan {
  /** Кого убрать с верхнего уровня в «Другие». */
  sweep: string[];
  /**
   * `keep` — оставить как есть;
   * `empty` — «Другие» пуста и не нужна, удалить;
   * `dissolve` — настоящих папок не осталось, вернуть её детей наверх и
   * удалить её саму.
   */
  others: 'keep' | 'empty' | 'dissolve';
}

/**
 * Третье правило: пока папок нет — все категории живут наверху, и это
 * нормально. Но стоит завести первую папку, и наверху не должно остаться ни
 * одной категории: всё, что не разложено руками, уходит в папку «Другие».
 *
 * Решено так (Расул, 25 ноября): меню наполовину разложенное читается хуже
 * плоского — гость видит две папки и россыпь разделов рядом и не понимает,
 * по какому принципу его просят искать.
 *
 * Обратный ход тоже нужен, иначе «Другие» останется навсегда: распустил
 * человек свою папку — настоящих папок не осталось, и меню возвращается к
 * плоскому виду, а не застревает одной папкой на всё.
 *
 * Сама «Другие» наверх не сметается и в счёт настоящих папок не идёт: иначе
 * она удерживала бы себя же.
 *
 * Чистая: читает строки, возвращает решение. База — забота вызывающего.
 */
export function planFolders(rows: readonly FolderRow[]): FolderPlan {
  const hasChildren = (id: string) =>
    rows.some((r) => r.parentCategoryId === id);

  const others = rows.find((r) => r.isOthers) ?? null;
  const realFolders = rows.filter((r) => !r.isOthers && hasChildren(r.id));

  if (realFolders.length === 0) {
    return { sweep: [], others: others && hasChildren(others.id) ? 'dissolve' : others ? 'empty' : 'keep' };
  }

  const sweep = rows
    .filter(
      (r) =>
        r.parentCategoryId === null && !r.isOthers && !hasChildren(r.id),
    )
    .map((r) => r.id);

  if (sweep.length === 0 && others && !hasChildren(others.id)) {
    return { sweep, others: 'empty' };
  }
  return { sweep, others: 'keep' };
}

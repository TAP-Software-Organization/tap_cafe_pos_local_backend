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

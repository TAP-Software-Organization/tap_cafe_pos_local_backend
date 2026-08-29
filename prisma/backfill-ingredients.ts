/// Fills in the ingredient lists on a menu that already exists.
///
/// `ingredients_*` arrived as nullable columns, so every dish seeded before
/// the migration has them empty and the clients simply hide the block. This
/// puts the text from `dish-ingredients.ts` onto the live rows by name,
/// touching nothing else — unlike `demo-menu.ts`, which rebuilds the menu and
/// wipes the orders that point at it.
///
/// Safe to run more than once. By default it leaves a dish that already has
/// ingredients alone, so a branch that has corrected the text keeps it:
///
///   npx ts-node prisma/backfill-ingredients.ts
///   npx ts-node prisma/backfill-ingredients.ts --overwrite
import { PrismaClient } from '@prisma/client';
import { INGREDIENTS } from './dish-ingredients';

const prisma = new PrismaClient();

const overwrite = process.argv.includes('--overwrite');

async function main(): Promise<void> {
  const dishes = await prisma.dish.findMany({
    where: { deletedAt: null },
    select: {
      id: true,
      nameEn: true,
      nameRu: true,
      ingredientsEn: true,
      ingredientsRu: true,
      ingredientsTm: true,
    },
  });

  let written = 0;
  const kept: string[] = [];
  const unknown: string[] = [];

  for (const dish of dishes) {
    const text = INGREDIENTS[dish.nameEn];
    if (!text) {
      unknown.push(`${dish.nameRu ?? '—'} (${dish.nameEn})`);
      continue;
    }

    const hasSome = [
      dish.ingredientsEn,
      dish.ingredientsRu,
      dish.ingredientsTm,
    ].some((value) => (value ?? '').trim() !== '');
    if (hasSome && !overwrite) {
      kept.push(dish.nameRu ?? dish.nameEn);
      continue;
    }

    await prisma.dish.update({
      where: { id: dish.id },
      data: {
        ingredientsEn: text.en,
        ingredientsRu: text.ru,
        ingredientsTm: text.tm,
      },
    });
    written += 1;
  }

  console.log(`${written} of ${dishes.length} dishes filled in`);
  if (kept.length) {
    console.log(`kept as they were (--overwrite to replace): ${kept.join(', ')}`);
  }
  if (unknown.length) {
    // Anything the branch added itself: there is no name to look up, and
    // inventing a recipe for a dish nobody described would be worse than a
    // blank field.
    console.log(`no ingredients written, not in the list: ${unknown.join(', ')}`);
  }
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());

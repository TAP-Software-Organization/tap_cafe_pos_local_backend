/**
 * Проставить блюду время готовки.
 *
 * Зачем. На карточке меню время готовки стояло под названием и отнимало у
 * него строку: высоту карточки сетка считает по названию и подвалу, про
 * третью строку она не знает, и у блюда с длинным названием вторая строка
 * обрезалась. Время переехало на снимок, к цене, — а проверить это было не
 * на чем: во всём меню Mado время заполнено ровно у одного блюда, и
 * название у него короткое. Расул попросил завести его «Говядине с
 * жареными бакладжанами», у которой название как раз в две строки.
 *
 * Что делает: пишет `prepMinutes` одному блюду по имени. Больше ничего.
 *
 * Важно: `dishes` синкуется. Когда бокс дотянется до сервера, время уедет
 * на прод, в живой филиал. Это обычное поле меню, а не пометка для теста,
 * но знать об этом стоит. Убрать обратно — тем же скриптом с --clear.
 *
 * Пишет через Prisma, поэтому триггеры захвата строку зафиксируют и сервер
 * сойдётся (SYNC-CONTRACT R8). По умолчанию только печатает.
 *
 *   npx ts-node scripts/set-dish-prep-minutes.ts "Говядина" 20 [--apply]
 *   npx ts-node scripts/set-dish-prep-minutes.ts "Говядина" --clear --apply
 */
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();
const args = process.argv.slice(2);
const APPLY = args.includes('--apply');
const CLEAR = args.includes('--clear');
const rest = args.filter((a) => !a.startsWith('--'));
const needle = rest[0];
const minutes = CLEAR ? null : Number(rest[1]);

async function main() {
  if (!needle || (!CLEAR && (!Number.isFinite(minutes!) || minutes! <= 0))) {
    console.error('Нужно: «часть названия» и минуты, либо --clear.');
    process.exitCode = 1;
    return;
  }

  const found = await prisma.dish.findMany({
    where: { nameRu: { contains: needle }, deletedAt: null },
    select: { id: true, nameRu: true, prepMinutes: true, branchId: true },
  });

  if (found.length === 0) {
    console.error(`По «${needle}» блюд не нашлось.`);
    process.exitCode = 1;
    return;
  }
  if (found.length > 1) {
    console.error(`По «${needle}» нашлось ${found.length} блюд — уточните:`);
    for (const d of found) console.error(`  ${d.nameRu}`);
    process.exitCode = 1;
    return;
  }

  const dish = found[0];
  console.log(
    `${dish.nameRu}: было ${dish.prepMinutes ?? 'не указано'} → станет ` +
      `${minutes ?? 'не указано'}`,
  );
  if (!APPLY) return console.log('Это прогон. С --apply запишу.');

  await prisma.dish.update({
    where: { id: dish.id },
    data: { prepMinutes: minutes },
  });
  console.log('Записано.');
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());

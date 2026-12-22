/**
 * Включить филиалу продажу времени столов.
 *
 * Зачем. Галочку ставит платформа — в супер-админке, и правильно: иначе
 * вкладка «Время столов» висела бы в каждом кафе страны. Но админка живёт на
 * проде, а прод отвечает только по LTE, и когда связи нет, посмотреть
 * бильярдные экраны на кассе не на чем (Расул, 21 дек 2026).
 *
 * Что делает: ставит `sellsTableTime` одному филиалу по имени или id.
 * Больше ничего — ни тарифов, ни столов.
 *
 * Пишет через Prisma, поэтому захват строки отработает как на обычной
 * записи: настройка уедет на сервер следующим синком и там останется —
 * поле не из тех, что облако держит за собой. То есть это ровно то же, что
 * нажать «Включить» в админке, только с другой стороны.
 *
 * Повторный запуск безопасен: филиал, где уже включено, пропускается.
 *
 *   npx ts-node scripts/enable-table-time.ts Mado          — покажет, что будет
 *   npx ts-node scripts/enable-table-time.ts Mado --apply  — запишет
 *   npx ts-node scripts/enable-table-time.ts Mado --off --apply — выключит
 */
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

const args = process.argv.slice(2);
const APPLY = args.includes('--apply');
const ON = !args.includes('--off');
const WHO = args.find((a) => !a.startsWith('--'));

async function main() {
  if (!WHO) {
    console.error('Кого включаем? Имя филиала или его id первым доводом.');
    process.exitCode = 1;
    return;
  }

  // По id ищем, только если это и правда id: Prisma на «Mado» в колонке uuid
  // падает разбором, а не пустым ответом.
  const isId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(WHO);
  const branches = await prisma.branch.findMany({
    where: isId ? { id: WHO } : { name: WHO },
    select: { id: true, name: true, sellsTableTime: true },
  });
  if (!branches.length) {
    console.error(`Филиала «${WHO}» нет. Какие есть:`);
    for (const b of await prisma.branch.findMany({
      select: { name: true, sellsTableTime: true },
    })) {
      console.error(`  ${b.name} — ${b.sellsTableTime ? 'включено' : 'выключено'}`);
    }
    process.exitCode = 1;
    return;
  }
  if (branches.length > 1) {
    console.error(`Под «${WHO}» подходит несколько филиалов — назовите id.`);
    process.exitCode = 1;
    return;
  }

  const [branch] = branches;
  console.log(`${branch.name} (${branch.id})`);
  console.log(`  было: ${branch.sellsTableTime ? 'включено' : 'выключено'}`);
  if (branch.sellsTableTime === ON) {
    console.log('  уже так — не трогаю.');
    return;
  }
  console.log(`  станет: ${ON ? 'включено' : 'выключено'}`);

  if (!APPLY) {
    console.log('Это прогон. С --apply запишу.');
    return;
  }
  await prisma.branch.update({ where: { id: branch.id }, data: { sellsTableTime: ON } });
  console.log('Готово. На сервер уедет следующим синком.');
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());

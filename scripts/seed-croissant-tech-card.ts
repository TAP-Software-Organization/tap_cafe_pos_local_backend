/**
 * Разовое: тестовая техкарта одного блюда — круассана.
 *
 * Зачем. Экран кухни получил кнопку «Техкарта», а проверять её не на чем: у
 * Mado склад выключен, продуктов ноль и карт ноль. Расул попросил завести
 * карту одному блюду, чтобы посмотреть, работает ли.
 *
 * Что заводит: четыре продукта (мука, масло, сахар, дрожжи) и карту
 * круассана на одну порцию. Количества взяты с потолка — это проверка
 * механики, а не рецептура кондитера.
 *
 * Чего НЕ делает: не включает складской учёт у филиала
 * (`branches.stock_enabled` остаётся как был) и не заводит ни остатков, ни
 * движений. Карта сама по себе ничего не списывает — списывает закрытие
 * заказа при включённом учёте.
 *
 * Важно: stock_products и stock_recipe_lines синкуются. Когда бокс
 * дотянется до сервера, эти строки уедут на прод, в живой филиал Mado.
 * Убрать их обратно — тем же скриптом с --remove.
 *
 * Пишет через Prisma, поэтому триггеры захвата строки зафиксируют и сервер
 * сойдётся (SYNC-CONTRACT R8). По умолчанию только печатает.
 *
 *   npx ts-node scripts/seed-croissant-tech-card.ts [--apply] [--remove]
 */
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();
const APPLY = process.argv.includes('--apply');
const REMOVE = process.argv.includes('--remove');

const CROISSANT = '1100b957-6edb-4e69-8b13-5184fdfbfebd';

/// Узнаваемый префикс: по нему же их потом и убирать.
const MARK = '[проба] ';

const COMPONENTS = [
  { nameEn: 'Flour', nameRu: 'Мука пшеничная', unit: 'G' as const, qty: '90' },
  { nameEn: 'Butter', nameRu: 'Масло сливочное', unit: 'G' as const, qty: '45' },
  { nameEn: 'Sugar', nameRu: 'Сахар', unit: 'G' as const, qty: '10' },
  { nameEn: 'Yeast', nameRu: 'Дрожжи', unit: 'G' as const, qty: '3' },
];

async function main() {
  // tenantId у продукта — сети, а не блюда: у блюда его нет, берём у филиала.
  const dish = await prisma.dish.findUnique({
    where: { id: CROISSANT },
    select: { id: true, branchId: true, nameEn: true, nameRu: true },
  });
  if (!dish) {
    console.error('Круассана нет в этой базе — нечего размечать.');
    process.exitCode = 1;
    return;
  }
  const branch = await prisma.branch.findUniqueOrThrow({
    where: { id: dish.branchId },
    select: { tenantId: true, name: true },
  });
  console.log(`Блюдо: ${dish.nameRu ?? dish.nameEn} (${dish.id}), филиал ${branch.name}`);

  if (REMOVE) {
    const mine = await prisma.stockProduct.findMany({
      where: { branchId: dish.branchId, nameRu: { startsWith: MARK } },
      select: { id: true, nameRu: true },
    });
    const lines = await prisma.stockRecipeLine.count({
      where: { branchId: dish.branchId, ownerKind: 'DISH', ownerId: dish.id },
    });
    console.log(`Убрать: карта круассана (${lines} строк) и ${mine.length} пробных продуктов.`);
    if (!APPLY) return console.log('Это прогон. С --apply уберу.');
    await prisma.stockRecipeLine.deleteMany({
      where: { branchId: dish.branchId, ownerKind: 'DISH', ownerId: dish.id },
    });
    await prisma.stockProduct.deleteMany({ where: { id: { in: mine.map((p) => p.id) } } });
    console.log('Убрано.');
    return;
  }

  const already = await prisma.stockRecipeLine.count({
    where: { branchId: dish.branchId, ownerKind: 'DISH', ownerId: dish.id },
  });
  if (already > 0) {
    console.log(`У круассана уже ${already} строк карты — ничего не трогаю.`);
    return;
  }

  console.log('Заведу продукты и карту на одну порцию:');
  for (const c of COMPONENTS) {
    console.log(`  ${MARK}${c.nameRu} — ${c.qty} ${c.unit.toLowerCase()}`);
  }
  if (!APPLY) return console.log('Это прогон. С --apply запишу.');

  for (const c of COMPONENTS) {
    const product = await prisma.stockProduct.create({
      data: {
        branchId: dish.branchId,
        tenantId: branch.tenantId,
        nameEn: `${MARK}${c.nameEn}`,
        nameRu: `${MARK}${c.nameRu}`,
        baseUnit: c.unit,
      },
    });
    await prisma.stockRecipeLine.create({
      data: {
        branchId: dish.branchId,
        ownerKind: 'DISH',
        ownerId: dish.id,
        productId: product.id,
        grossQty: c.qty,
      },
    });
  }
  console.log('Готово: карта круассана на месте.');
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());

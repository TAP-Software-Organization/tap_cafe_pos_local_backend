/**
 * Перенести процент за обслуживание из филиала в справочник услуг.
 *
 * Зачем. Процент был отдельным понятием: число на филиале
 * (`branches.service_tax_percent`), своя колонка в заказе, свой расчёт рядом
 * с расчётом услуг и своя строка в чеке. При этом он и есть услуга — «за то,
 * что вас обслужили», — просто заведённая мимо справочника, где уже живут
 * VIP-комната, пробковый сбор и «минус 20% персоналу». Код больше этот
 * процент не читает; чтобы заведения не остались без обслуживания, его надо
 * один раз переложить.
 *
 * Что делает: каждому филиалу с ненулевым процентом заводит автоуслугу
 * «Обслуживание» — PERCENT на ту же величину, наценка, без зала, то есть на
 * все столы. Филиалы, где процента не было, не трогает: у них обслуживания и
 * не было.
 *
 * Чего НЕ делает: не обнуляет `service_tax_percent`. Колонка синкуется, и
 * боксы, которые ещё не обновились, читают её по-прежнему — пока они живы,
 * число должно остаться на месте. Обнулить её можно будет, когда последний
 * бокс обновится.
 *
 * Повторный запуск безопасен: филиал, у которого автоуслуга уже есть,
 * пропускается.
 *
 * Пишет через Prisma, поэтому триггеры захвата строки зафиксируют и сервер
 * сойдётся (SYNC-CONTRACT R8). По умолчанию только печатает.
 *
 *   npx ts-node scripts/service-percent-to-service.ts [--apply]
 */
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();
const APPLY = process.argv.includes('--apply');

async function main() {
  const branches = await prisma.branch.findMany({
    select: { id: true, name: true, serviceTaxPercent: true },
    orderBy: { name: 'asc' },
  });

  let planned = 0;
  for (const branch of branches) {
    const percent = branch.serviceTaxPercent ?? 0;
    if (percent <= 0) continue;

    const already = await prisma.serviceCharge.findFirst({
      where: { branchId: branch.id, isAuto: true, deletedAt: null },
      select: { id: true, amount: true },
    });
    if (already) {
      console.log(
        `${branch.name}: автоуслуга уже есть (${already.amount}) — пропускаю`,
      );
      continue;
    }

    planned++;
    console.log(`${branch.name}: ${percent}% → автоуслуга «Обслуживание»`);
    if (!APPLY) continue;

    await prisma.serviceCharge.create({
      data: {
        branchId: branch.id,
        name: 'Service',
        nameRu: 'Обслуживание',
        nameTm: 'Hyzmat',
        direction: 'CHARGE',
        chargeType: 'PERCENT',
        amount: percent,
        isAuto: true,
        isActive: true,
        // Первой в списке: это та услуга, которая стоит на каждом заказе.
        sortOrder: 0,
      },
    });
  }

  if (planned === 0) {
    console.log('Переносить нечего.');
    return;
  }
  console.log(APPLY ? 'Готово.' : 'Это прогон. С --apply запишу.');
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());

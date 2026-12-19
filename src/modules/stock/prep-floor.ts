import { $Enums, Prisma } from '@prisma/client';

/**
 * Заготовка не уходит в минус: чего не хватило, берётся её составом
 * (Расул, 15 дек 2026).
 *
 * Полуфабрикат списывается как он есть — соус уходит соусом, а не майонезом
 * и паприкой, из которых его сварили (карточка #130). Но пока кухня не успела
 * записать варку, на полке соуса ноль, и продажа уводила его в минус: отчёт
 * показывал «-480 г соуса» при полном ведре майонеза рядом.
 *
 * Правило: заготовку ниже нуля не опускаем. Сколько её есть — столько и
 * списываем, остаток раскладываем на её собственную техкарту в пропорции к
 * плановому выходу. Ингредиенты в минус уходить могут: там минус означает
 * «приход не внесён», и это честный сигнал кладовщику.
 *
 * Чистая функция: ни базы, ни времени — только числа, поэтому проверяется
 * тестами без приложения.
 */

const ZERO = new Prisma.Decimal(0);

/** Техкарта заготовки: сколько чего уходит на один её выход. */
export interface PrepRecipe {
  /** Сколько заготовки даёт один прогон карты, в её базовой единице. */
  plannedYield: Prisma.Decimal;
  lines: { productId: string; grossQty: Prisma.Decimal }[];
}

/**
 * Выход карты, когда кафе его не вписало (Расул, 19 дек 2026).
 *
 * В Lounge Bar выход пустой у 36 заготовок из 39, и правило выше молчало:
 * белый соус ушёл в −24 кг. Считаем так, как карту и составляют: штучная
 * карта написана на одну штуку, весовая и наливная дают столько, сколько в
 * них положили — нетто, если оно указано, иначе брутто; миллилитр за грамм.
 * Штучные строки (яйцо, пучок зелени) веса не имеют и в сумму не входят.
 *
 * Это оценка: выкипание и ужарку она не знает. Вписанный выход всегда
 * главнее, а null — когда и оценить не из чего.
 */
export function yieldOf(
  prep: { baseUnit: $Enums.StockUnit; plannedYield: Prisma.Decimal | null },
  lines: { grossQty: Prisma.Decimal; netQty: Prisma.Decimal | null; unit: $Enums.StockUnit | undefined }[],
): Prisma.Decimal | null {
  if (prep.plannedYield?.gt(0)) return prep.plannedYield;
  if (prep.baseUnit === 'PCS') return new Prisma.Decimal(1);
  const sum = lines
    .filter((l) => l.unit === 'G' || l.unit === 'ML')
    .reduce((acc, l) => acc.add(l.netQty?.gt(0) ? l.netQty : l.grossQty), ZERO);
  return sum.gt(0) ? sum : null;
}

export interface SpendInput {
  /** Что нужно продаже: позиция → количество в базовой единице. */
  demand: Map<string, Prisma.Decimal>;
  /** Что лежит на полке. Чего нет в карте — ноль. */
  onHand: Map<string, Prisma.Decimal>;
  /** Позиции, у которых есть своя техкарта. */
  preps: Map<string, PrepRecipe>;
  /**
   * Сколько уровней вложенности разворачивать. Заготовка из заготовки у нас
   * пока не встречалась, но запас есть, а предел защищает от карты, которая
   * ссылается сама на себя.
   */
  depth?: number;
}

/**
 * Что на самом деле уйдёт с полки.
 *
 * `onHand` уменьшается по ходу: две порции одного соуса в счёте не могут
 * списать одни и те же 30 граммов дважды.
 */
export function spendWithPrepFloor(input: SpendInput): Map<string, Prisma.Decimal> {
  const { demand, onHand, preps } = input;
  const left = new Map<string, Prisma.Decimal>();
  for (const [productId, qty] of onHand) left.set(productId, qty.gt(0) ? qty : ZERO);

  const out = new Map<string, Prisma.Decimal>();
  const add = (productId: string, qty: Prisma.Decimal) => {
    if (qty.lte(0)) return;
    out.set(productId, (out.get(productId) ?? ZERO).add(qty));
  };

  const queue: { productId: string; qty: Prisma.Decimal; depth: number }[] = [];
  for (const [productId, qty] of demand) queue.push({ productId, qty, depth: input.depth ?? 4 });

  while (queue.length) {
    const want = queue.shift()!;
    if (want.qty.lte(0)) continue;
    const prep = preps.get(want.productId);

    // Обычный ингредиент — уходит как уходил, хоть в минус.
    if (!prep) {
      add(want.productId, want.qty);
      continue;
    }
    // Выход не заполнен: на что делить — неизвестно, поэтому списываем саму
    // заготовку. Так же поступаем, когда вложенность исчерпана.
    if (!prep.plannedYield.gt(0) || !prep.lines.length || want.depth <= 0) {
      add(want.productId, want.qty);
      continue;
    }

    const have = left.get(want.productId) ?? ZERO;
    const take = Prisma.Decimal.min(have, want.qty);
    if (take.gt(0)) {
      left.set(want.productId, have.sub(take));
      add(want.productId, take);
    }
    const short = want.qty.sub(take);
    if (short.lte(0)) continue;

    // Остаток — составом, в пропорции к плановому выходу.
    const runs = short.div(prep.plannedYield);
    for (const line of prep.lines) {
      queue.push({ productId: line.productId, qty: line.grossQty.mul(runs), depth: want.depth - 1 });
    }
  }
  return out;
}

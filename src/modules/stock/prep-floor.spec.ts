import { Prisma } from '@prisma/client';

import { PrepRecipe, spendWithPrepFloor, yieldOf } from './prep-floor';

/**
 * Заготовка не уходит ниже нуля, её ингредиенты — могут (15 дек 2026).
 */
const dec = (n: number | string) => new Prisma.Decimal(n);
const num = (m: Map<string, Prisma.Decimal>) =>
  Object.fromEntries([...m].map(([k, v]) => [k, Number(v.toDecimalPlaces(6))]));

// Пикантный соус «Алтын Бильярда»: 1040 г выхода из майонеза, паприки и кинзы.
const sauce: PrepRecipe = {
  plannedYield: dec(1040),
  lines: [
    { productId: 'mayo', grossQty: dec(800) },
    { productId: 'paprika', grossQty: dec(300) },
    { productId: 'cilantro', grossQty: dec(100) },
  ],
};
const preps = new Map([['sauce', sauce]]);

describe('продажа блюда с заготовкой в техкарте', () => {
  it('заготовки хватает — уходит она сама, состав не трогаем', () => {
    const out = spendWithPrepFloor({
      demand: new Map([['sauce', dec(65)]]),
      onHand: new Map([['sauce', dec(500)]]),
      preps,
    });
    expect(num(out)).toEqual({ sauce: 65 });
  });

  it('заготовки ноль — вся закладка разворачивается в её ингредиенты', () => {
    const out = spendWithPrepFloor({
      demand: new Map([['sauce', dec(104)]]),
      onHand: new Map([['sauce', dec(0)]]),
      preps,
    });
    // 104 г — это десятая часть выхода, значит десятая часть каждой строки.
    expect(num(out)).toEqual({ mayo: 80, paprika: 30, cilantro: 10 });
  });

  it('заготовки меньше, чем нужно — берём остаток с полки, недостачу составом', () => {
    const out = spendWithPrepFloor({
      demand: new Map([['sauce', dec(169)]]),
      onHand: new Map([['sauce', dec(65)]]),
      preps,
    });
    // 65 списали как соус, на 104 г не хватило — это десятая часть карты.
    expect(num(out)).toEqual({ sauce: 65, mayo: 80, paprika: 30, cilantro: 10 });
  });

  it('заготовка уже в минусе — считаем её нулём, ниже не опускаем', () => {
    const out = spendWithPrepFloor({
      demand: new Map([['sauce', dec(104)]]),
      onHand: new Map([['sauce', dec(-300)]]),
      preps,
    });
    expect(num(out)).toEqual({ mayo: 80, paprika: 30, cilantro: 10 });
  });

  it('две порции одного соуса не списывают одни и те же граммы дважды', () => {
    const out = spendWithPrepFloor({
      demand: new Map([['sauce', dec(208)]]),
      onHand: new Map([['sauce', dec(104)]]),
      preps,
    });
    expect(num(out)).toEqual({ sauce: 104, mayo: 80, paprika: 30, cilantro: 10 });
  });

  it('обычный ингредиент как уходил, так и уходит — хоть в минус', () => {
    const out = spendWithPrepFloor({
      demand: new Map([
        ['rice', dec(100)],
        ['salt', dec(2)],
      ]),
      onHand: new Map([['rice', dec(0)]]),
      preps,
    });
    expect(num(out)).toEqual({ rice: 100, salt: 2 });
  });

  it('ингредиент заготовки, который лежит в блюде и сам по себе, складывается в одну строку', () => {
    const out = spendWithPrepFloor({
      demand: new Map([
        ['sauce', dec(104)],
        ['mayo', dec(20)],
      ]),
      onHand: new Map([['sauce', dec(0)]]),
      preps,
    });
    expect(num(out)).toEqual({ mayo: 100, paprika: 30, cilantro: 10 });
  });

  it('заготовка внутри заготовки разворачивается до обычных ингредиентов', () => {
    const nested = new Map<string, PrepRecipe>([
      ['dough', { plannedYield: dec(1000), lines: [{ productId: 'sauce', grossQty: dec(520) }] }],
      ['sauce', sauce],
    ]);
    const out = spendWithPrepFloor({
      demand: new Map([['dough', dec(100)]]),
      onHand: new Map(),
      preps: nested,
    });
    // 100 г теста — 52 г соуса; соуса нет, значит его состав на 52/1040 карты.
    expect(num(out)).toEqual({ mayo: 40, paprika: 15, cilantro: 5 });
  });

  it('карта, которая ссылается сама на себя, не зацикливает — упирается в предел', () => {
    const loop = new Map<string, PrepRecipe>([
      ['a', { plannedYield: dec(100), lines: [{ productId: 'a', grossQty: dec(100) }] }],
    ]);
    const out = spendWithPrepFloor({ demand: new Map([['a', dec(50)]]), onHand: new Map(), preps: loop });
    expect(num(out)).toEqual({ a: 50 });
  });

  it('у заготовки не заполнен выход — списываем её саму, гадать не на чем', () => {
    const noYield = new Map<string, PrepRecipe>([
      ['sauce', { plannedYield: dec(0), lines: sauce.lines }],
    ]);
    const out = spendWithPrepFloor({
      demand: new Map([['sauce', dec(65)]]),
      onHand: new Map(),
      preps: noYield,
    });
    expect(num(out)).toEqual({ sauce: 65 });
  });
});

/**
 * Выход не вписан — в Lounge Bar так у 36 заготовок из 39 (19 дек 2026).
 */
describe('выход заготовки, когда кафе его не вписало', () => {
  const line = (grossQty: number, unit: 'G' | 'ML' | 'PCS', netQty: number | null = null) => ({
    grossQty: dec(grossQty),
    netQty: netQty === null ? null : dec(netQty),
    unit,
  });
  const none = { baseUnit: 'G' as const, plannedYield: null };

  it('весовая карта даёт столько, сколько в неё положили; зелень пучками — не вес', () => {
    // «Белый соус» Lounge Bar.
    const out = yieldOf(none, [line(7500, 'G'), line(5000, 'ML'), line(400, 'G'), line(200, 'G'), line(20, 'G'), line(10, 'G'), line(4, 'PCS')]);
    expect(Number(out)).toBe(13130);
  });

  it('нетто главнее брутто: «Говядина готовая» — 10,5 кг из 15', () => {
    expect(Number(yieldOf(none, [line(15000, 'G', 10500), line(60, 'G')]))).toBe(10560);
  });

  it('штучная карта написана на одну штуку: «Чорек»', () => {
    expect(Number(yieldOf({ baseUnit: 'PCS', plannedYield: null }, [line(100, 'G'), line(0.09, 'PCS')]))).toBe(1);
  });

  it('вписанный выход главнее оценки, ноль — то же, что пусто', () => {
    expect(Number(yieldOf({ baseUnit: 'G', plannedYield: dec(1046) }, [line(9999, 'G')]))).toBe(1046);
    expect(Number(yieldOf({ baseUnit: 'G', plannedYield: dec(0) }, [line(500, 'G')]))).toBe(500);
  });

  it('оценить не из чего — null, заготовка списывается собой, как раньше', () => {
    expect(yieldOf(none, [line(2, 'PCS')])).toBeNull();
    expect(yieldOf(none, [{ grossQty: dec(5), netQty: null, unit: undefined }])).toBeNull();
  });
});

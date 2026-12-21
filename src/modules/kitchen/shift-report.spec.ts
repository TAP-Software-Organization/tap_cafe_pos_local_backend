import { buildShiftReport, type ShiftReportParams } from './escpos-printer';

/// Отчёт о смене — бумага, которая выходит при закрытии (Расул, 16 дек 2026):
/// «сколько было скидок, сколько взялось за сервис, сколько должно быть,
/// сколько есть, сколько отдали или внесли».
function visibleLines(ticket: string): string[] {
  return ticket
    .replace(/\x1b@|\x1bB..|\x1bt.|\x1bE.|\x1ba.|\x1bd.|\x1bm|\x1d!.|\x1c\.|\x1b3.|\x1b2/g, '')
    .split('\n');
}

const report = (over: Partial<ShiftReportParams> = {}) =>
  buildShiftReport({
    branchName: 'Алтын Бильярд',
    lang: 'ru',
    // Местное время машины: чек печатается по часам кассы, а у GitHub они в UTC.
    openedAt: new Date(2026, 11, 16, 9, 0),
    closedAt: new Date(2026, 11, 17, 2, 30),
    openedBy: 'Мурат',
    closedBy: 'Мурат',
    bills: 12,
    cancelledCount: 1,
    cancelledTotal: '45.00',
    dishes: '800.00',
    tableTime: '400.00',
    serviceCharges: '120.00',
    discounts: '70.00',
    delivery: '0.00',
    booking: '0.00',
    tax: '0.00',
    revenue: '1250.00',
    payments: { cash: '900.00', card: '350.00', other: '0.00' },
    onCredit: '0.00',
    refunds: { cash: '0.00', card: '0.00', other: '0.00' },
    debtsRepaid: { cash: '0.00', card: '0.00' },
    drawer: {
      opening: '100.00',
      cashIn: '50.00',
      expenses: '30.00',
      advances: '0.00',
      cashOut: '200.00',
      transfersIn: '0.00',
      transfersOut: '0.00',
      expectedCash: '820.00',
      countedCash: '800.00',
      cashDifference: '-20.00',
      expectedCard: '350.00',
      countedCard: '350.00',
      cardDifference: '0.00',
    },
    note: null,
    ...over,
  });

const lineWith = (ticket: string, label: string) =>
  visibleLines(ticket).find((l) => l.startsWith(label));

describe('отчёт о смене', () => {
  it('называет кафе, время смены и кассира одной строкой, когда он один', () => {
    const lines = visibleLines(report());
    expect(lines).toContain('ОТЧЁТ О СМЕНЕ');
    expect(lines).toContain('Алтын Бильярд');
    expect(lineWith(report(), 'Открыта')).toContain('09:00 16.12.2026');
    expect(lineWith(report(), 'Закрыта')).toContain('02:30 17.12.2026');
    expect(lineWith(report(), 'Кассир')).toContain('Мурат');
    // Один человек — одна строка, без «(открыл)» и «(закрыл)».
    expect(visibleLines(report()).filter((l) => l.startsWith('Кассир'))).toHaveLength(1);
  });

  it('смену сдали другому — на бумаге оба', () => {
    const lines = visibleLines(report({ closedBy: 'Айдар' }));
    expect(lines.filter((l) => l.startsWith('Кассир'))).toHaveLength(2);
    expect(lines.some((l) => l.includes('Мурат'))).toBe(true);
    expect(lines.some((l) => l.includes('Айдар'))).toBe(true);
  });

  it('продажи: блюда, время столов, обслуживание и скидки — каждое своей строкой', () => {
    const t = report();
    expect(lineWith(t, 'Чеков')).toContain('12');
    // 1250 на 12 чеков.
    expect(lineWith(t, 'Средний чек')).toContain('104.17');
    expect(lineWith(t, 'Блюда и напитки')).toContain('800.00');
    expect(lineWith(t, 'Время столов')).toContain('400.00');
    expect(lineWith(t, 'Обслуживание')).toContain('120.00');
    expect(lineWith(t, 'Скидка')).toContain('-70.00');
    expect(lineWith(t, 'ВЫРУЧКА')).toContain('1250.00');
  });

  /// Главное свойство бумаги: строки продаж складываются ровно в ту
  /// выручку, которая на ней напечатана. Иначе старший смены считает сам и
  /// каждый раз получает другое число.
  it('строки продаж складываются в напечатанную выручку', () => {
    const t = report({
      dishes: '800.00',
      tableTime: '400.00',
      serviceCharges: '120.00',
      delivery: '15.00',
      booking: '10.00',
      tax: '5.00',
      discounts: '70.00',
      revenue: '1280.00',
    });
    // 800 + 400 + 120 + 15 + 10 + 5 − 70 = 1280.
    expect(lineWith(t, 'Доставка')).toContain('15.00');
    expect(lineWith(t, 'Бронь стола')).toContain('10.00');
    expect(lineWith(t, 'Налог')).toContain('5.00');
    expect(lineWith(t, 'ВЫРУЧКА')).toContain('1280.00');
  });

  /// В кафе без доставки и брони эти строки только мешают читать.
  it('доставки, брони и налога нет на бумаге, когда их не брали', () => {
    const lines = visibleLines(report());
    for (const label of ['Доставка', 'Бронь стола', 'Налог']) {
      expect(lines.some((l) => l.startsWith(label))).toBe(false);
    }
  });

  /// Обычное кафе временем не торгует, и строка «Время столов 0.00» там —
  /// повод гадать, что это такое.
  it('без бильярда строки о времени столов нет', () => {
    const t = report({ tableTime: '0.00' });
    expect(visibleLines(t).some((l) => l.startsWith('Время столов'))).toBe(false);
  });

  /// Шаги ящика должны складываться в напечатанное «должно быть» — ради
  /// этого бумагу и читают с карандашом.
  it('шаги ящика складываются в «должно быть», долги погашенные в кассу тоже', () => {
    const t = report({
      payments: { cash: '2170.00', card: '650.00', other: '0.00' },
      refunds: { cash: '17.00', card: '0.00', other: '0.00' },
      debtsRepaid: { cash: '80.00', card: '0.00' },
      drawer: {
        opening: '200.00', cashIn: '50.00', expenses: '85.00', advances: '100.00',
        cashOut: '1500.00', transfersIn: '0.00', transfersOut: '0.00',
        expectedCash: '798.00', countedCash: '798.00', cashDifference: '0.00',
        expectedCard: '650.00', countedCard: '650.00', cardDifference: '0.00',
      },
    });
    // 200 + 2170 − 17 + 80 + 50 − 85 − 100 − 1500 = 798.
    expect(lineWith(t, 'Погашено долгов')).toContain('80.00');
    expect(lineWith(t, 'Должно быть')).toContain('798.00');

    // Складываем сами шаги ящика — так же, как это делает карандашом
    // старший смены.
    const lines = visibleLines(t);
    const from = lines.indexOf('ДЕНЕЖНЫЙ ЯЩИК');
    const to = lines.findIndex((l, i) => i > from && l.startsWith('Должно быть'));
    const sum = lines
      .slice(from + 1, to)
      .map((l) => Number(l.trim().split(/\s+/).pop()))
      .filter((n) => Number.isFinite(n))
      .reduce((a, b) => a + b, 0);
    expect(Math.round(sum * 100) / 100).toBe(798);
  });

  it('ящик расписан по шагам и сходится с «должно быть»', () => {
    const t = report();
    expect(lineWith(t, 'На начало')).toContain('100.00');
    expect(lineWith(t, 'Оплаты наличными')).toContain('900.00');
    expect(lineWith(t, 'Внесения')).toContain('50.00');
    expect(lineWith(t, 'Расходы')).toContain('-30.00');
    expect(lineWith(t, 'Изъятия')).toContain('-200.00');
    expect(lineWith(t, 'Должно быть')).toContain('820.00');
    expect(lineWith(t, 'Пересчитано')).toContain('800.00');
    // 100 + 900 + 50 − 30 − 200 = 820: то же, что печатает «должно быть».
  });

  /// Минус на ленте легко прочесть как дефис, поэтому расхождение названо
  /// словом — ради этой строки отчёт и печатают.
  it('расхождение называет словом: недостача, излишек или «сходится»', () => {
    const withCash = (countedCash: string, cashDifference: string) =>
      report({
        drawer: {
          opening: '100.00', cashIn: '0.00', expenses: '0.00', advances: '0.00',
          cashOut: '0.00', transfersIn: '0.00', transfersOut: '0.00',
          expectedCash: '1000.00', countedCash, cashDifference,
          expectedCard: '350.00', countedCard: '350.00', cardDifference: '0.00',
        },
      });

    expect(lineWith(withCash('980.00', '-20.00'), 'Недостача')).toContain('20.00');
    // Излишек печатается без минуса: это не долг кассира, а лишние деньги.
    expect(lineWith(withCash('1030.00', '30.00'), 'Излишек')).toContain('30.00');
    expect(lineWith(withCash('1000.00', '0.00'), 'Сходится')).toContain('0.00');
  });

  it('терминал без пересчёта не выдумывает разницы', () => {
    const t = report({
      drawer: {
        opening: '100.00', cashIn: '0.00', expenses: '0.00', advances: '0.00',
        cashOut: '0.00', transfersIn: '0.00', transfersOut: '0.00',
        expectedCash: '1000.00', countedCash: '1000.00', cashDifference: '0.00',
        expectedCard: '350.00', countedCard: null, cardDifference: null,
      },
    });
    const lines = visibleLines(t);
    expect(lines.some((l) => l.includes('не считали'))).toBe(true);
    // Сошедшийся ящик говорит об этом прямо, чтобы ноль не искали глазами.
    expect(lines.some((l) => l.startsWith('Сходится'))).toBe(true);
  });

  /// Счёт в долг даёт выручку без денег: без строки «В долг» кассир сводит
  /// оплаты с выручкой и не сходится.
  it('счета в долг печатаются отдельной строкой', () => {
    const t = report({ onCredit: '150.00', payments: { cash: '750.00', card: '350.00', other: '0.00' } });
    expect(lineWith(t, 'В долг')).toContain('150.00');
    // 750 + 350 + 150 = 1250 — напечатанная выручка.
    expect(lineWith(t, 'ВЫРУЧКА')).toContain('1250.00');
    expect(visibleLines(report()).some((l) => l.startsWith('В долг'))).toBe(false);
  });

  it('отменённые заказы считает отдельно от выручки', () => {
    expect(lineWith(report({ cancelledItemsCount: 2 }), 'Отменено заказов')).toContain(
      '1 / 2 блюда / 45.00',
    );
    // Расул, 19 дек 2026: ноль печатается наравне с остальным — «отменили
    // ноль» и «отмены не считаем» на бумаге должны выглядеть по-разному.
    const lines = visibleLines(report({ cancelledCount: 0, cancelledTotal: '0.00' }));
    expect(lines.find((l) => l.startsWith('Отменено заказов'))).toContain('0 / 0 блюд / 0.00');
  });

  it('заметку кассира печатает и оставляет место для подписи', () => {
    const t = report({ note: 'Разменяли сотню у соседей' });
    expect(visibleLines(t).some((l) => l.includes('Разменяли сотню'))).toBe(true);
    expect(visibleLines(t).some((l) => l.startsWith('Подпись'))).toBe(true);
  });

  it('узкая лента не режет суммы', () => {
    const t = report({ paperWidth: 58 });
    for (const line of visibleLines(t)) expect(line.length).toBeLessThanOrEqual(32);
    expect(lineWith(t, 'Должно быть')).toContain('820.00');
  });

  it('снятые со счёта блюда печатаются своей строкой', () => {
    // Отменённый заказ и снятое блюдо — разные вещи: в первом случае гость
    // ушёл не поев, во втором счёт остался, а порция куда-то делась.
    const lines = visibleLines(
      report({ voidedItemsCount: 9, voidedItemsTotal: '357.00' }),
    );

    expect(lines.some((l) => l.startsWith('Отменено блюд'))).toBe(true);
    expect(lines.find((l) => l.startsWith('Отменено блюд'))).toContain(
      '9 / 357.00',
    );
  });

  it('смена без снятых блюд печатает ноль', () => {
    const lines = visibleLines(report({ voidedItemsCount: 0 }));

    expect(lines.find((l) => l.startsWith('Отменено блюд'))).toContain('0 / 0.00');
  });

  it('в отменённых заказах печатаются и порции', () => {
    const line = lineWith(
      report({ cancelledCount: 2, cancelledItemsCount: 5, cancelledTotal: '450.00' }),
      'Отменено заказов',
    );

    expect(line).toContain('2 / 5 блюд / 450.00');
  });

  it('порции склоняются по-русски', () => {
    const dishes = (n: number) =>
      lineWith(report({ cancelledCount: 1, cancelledItemsCount: n }), 'Отменено заказов');

    expect(dishes(1)).toContain('1 блюдо');
    expect(dishes(3)).toContain('3 блюда');
    expect(dishes(7)).toContain('7 блюд');
    // Одиннадцать кончается на единицу, а считается как «блюд».
    expect(dishes(11)).toContain('11 блюд');
    expect(dishes(22)).toContain('22 блюда');
  });

  it('на узкой ленте в той же строке остаются одни числа', () => {
    const line = lineWith(
      report({ paperWidth: 58, cancelledCount: 2, cancelledItemsCount: 5, cancelledTotal: '450.00' }),
      'Отменено заказов',
    );

    expect(line).toContain('2 / 5 / 450.00');
    expect(line?.length ?? 0).toBeLessThanOrEqual(32);
  });
});
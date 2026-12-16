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
    openedAt: new Date('2026-12-16T09:00:00+05:00'),
    closedAt: new Date('2026-12-17T02:30:00+05:00'),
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
    expect(lineWith(report(), 'Отменено заказов')).toContain('1 / 45.00');
    expect(visibleLines(report({ cancelledCount: 0 })).some((l) => l.startsWith('Отменено'))).toBe(false);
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
});

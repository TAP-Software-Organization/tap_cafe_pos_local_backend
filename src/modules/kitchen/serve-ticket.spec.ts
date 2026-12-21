import { NARROW_ROLL_WIDTH, ROLL_WIDTH, buildServeTicket } from './escpos-printer';

/// Чек подачи (9 дек 2026, как в iiko): выходит после «готово» на экране.
const strip = (line: string) =>
  line.replace(/\x1b@|\x1bB..|\x1bt.|\x1bE.|\x1ba.|\x1bd.|\x1bm|\x1d!.|\x1c\.|\x1b3.|\x1b2/g, '');

/// Сколько колонок занимает строка: двойная ширина — две на знак.
const widthOf = (raw: string) =>
  raw.includes('\x1d!\x11') ? strip(raw).length * 2 : strip(raw).length;

const ticket = (paperWidth: number, lang: 'ru' | 'en' | 'tm' = 'ru') =>
  buildServeTicket({
    orderNumber: 1234,
    lang,
    tableLabel: 'Терраса / 7',
    orderType: 'DINE_IN',
    waiterName: 'Jemal',
    readyAt: ['Гриль'],
    paperWidth,
    items: [
      { name: 'Шашлык из баранины (большой)', quantity: 2, details: ['+ лук'], note: 'без перца' },
      { name: 'Плов', quantity: 1, details: [] },
    ],
  });

describe('buildServeTicket', () => {
  it('prints the public number big, the table, the waiter and what is ready', () => {
    const text = strip(ticket(80));
    // Публичный номер 1…100, не сквозной.
    expect(text).toContain('#34');
    expect(text).not.toContain('#1234');
    expect(text).toContain('Стол: 7');
    expect(text).toContain('К ПОДАЧЕ');
    expect(text).toContain('Официант: Jemal');
    expect(text).toContain('Готово: Гриль');
    // Блюда таблицей: название слева, количество справа (Расул, 21 дек 2026).
    const row = (what: string) =>
      text.split('\n').find((l) => l.includes(what)) ?? '';
    expect(row('Шашлык')).toMatch(/^│ Шашлык из баранины \(большой\) +│ +2 │$/);
    expect(row('Плов')).toMatch(/^│ Плов +│ +1 │$/);
    expect(text).toContain('+ лук');
    expect(text).toContain('! без перца');
    expect(text).toMatch(/Время: \d\d:\d\d/);
    // Номер — крупным шрифтом.
    expect(ticket(80)).toMatch(/\x1d!\x11\x1bE1#34/);
  });

  it('leaves the waiter off when there is none', () => {
    const text = strip(
      buildServeTicket({
        orderNumber: 5,
        lang: 'ru',
        orderType: 'TAKEAWAY',
        items: [{ name: 'Плов', quantity: 1, details: [] }],
      }),
    );
    expect(text).toContain('С СОБОЙ');
    expect(text).not.toContain('Официант');
    expect(text).not.toContain('Готово:');
  });

  it.each([
    [80, ROLL_WIDTH],
    [58, NARROW_ROLL_WIDTH],
  ])('fits a %i mm roll', (paper, columns) => {
    for (const line of ticket(paper).split('\n')) {
      expect(widthOf(line)).toBeLessThanOrEqual(columns);
    }
  });

  it('speaks Turkmen and English too', () => {
    expect(strip(ticket(80, 'tm'))).toContain('BERMELI');
    expect(strip(ticket(80, 'en'))).toContain('TO SERVE');
  });
});

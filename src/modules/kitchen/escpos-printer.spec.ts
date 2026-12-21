import {
  ROLL_WIDTH,
  named,
  blockingFault,
  decodeStatus,
  buildAmendTicket,
  buildCancelTicket,
  buildReceipt,
  buildTicket,
  composeReceipt,
  encodeTicket,
  renderPreview,
  sanitize,
  printsBlock,
  sizeIsFree,
  styleOf,
  type ReceiptDesign,
} from './escpos-printer';

/// Everything the printer acts on rather than prints, removed — what is left
/// is the ink on the paper, which is what these assertions are about.
function visibleLines(ticket: string): string[] {
  return ticket
    .replace(/\x1b@|\x1bB..|\x1bt.|\x1bE.|\x1ba.|\x1bd.|\x1bm|\x1d!.|\x1c\.|\x1b3.|\x1b2/g, '')
    .split('\n');
}

const receipt = (overrides: Partial<Parameters<typeof buildReceipt>[0]> = {}) =>
  buildReceipt({
    branchName: 'Main Branch',
    orderNumber: 11,
    lang: 'en',
    tableLabel: 'Table 3',
    items: [
      { name: 'Lemonade', quantity: 2, unitPrice: '22.00', totalPrice: '44.00', details: [] },
    ],
    subtotal: '44.00',
    discountTotal: '0.00',
    serviceCharge: '4.40',
    serviceChargePercent: 10,
    total: '48.40',
    currency: 'TMT',
    ...overrides,
  });

describe('ticket text', () => {
  it('replaces characters the printer has no glyph for', () => {
    // An em dash written straight to the roll came out as garbage, because the
    // printer reads single bytes and the dash is three.
    expect(sanitize('Order #9 — Table 3')).toBe('Order #9 - Table 3');
    expect(sanitize('“quoted” … it’s')).toBe('"quoted" ... it\'s');
    // Turkmen letters are not among them any more — the printer has a page
    // that carries them. Turkish ones it has no page for still go.
    expect(sanitize('Şüle nahar')).toBe('Şüle nahar');
    expect(sanitize('ğıİĞ')).toBe('giIG');
  });

  it('still strips control bytes, which could carry printer commands', () => {
    // The escape byte goes; the letters that followed it stay as plain text,
    // which is the point — they must not reach the printer as a command.
    expect(sanitize('cut\x1bmhere')).toBe('cut mhere');
    expect(sanitize('cut\x1bmhere')).not.toContain('\x1b');
  });

  it('leaves Cyrillic alone for the code page to carry', () => {
    expect(sanitize('Кофе')).toBe('Кофе');
  });
});

describe('encoding', () => {
  it('writes ASCII unchanged', () => {
    expect(encodeTicket('TOTAL 48.40')).toEqual(Buffer.from('TOTAL 48.40', 'ascii'));
  });

  it('writes Cyrillic as single PC866 bytes, not UTF-8 pairs', () => {
    // 'Кофе' is 8 bytes in UTF-8 and 4 in the code page the printer is set
    // to, behind the three that select that page.
    const bytes = encodeTicket('Кофе');
    expect([...bytes]).toEqual([0x1b, 0x74, 0x11, 0x8a, 0xae, 0xe4, 0xa5]);
  });

  it('substitutes rather than emitting bytes that would print as noise', () => {
    expect([...encodeTicket('漢')]).toEqual([0x3f]);
  });

  it('selects the Cyrillic code page before any text', () => {
    const printed = receipt();
    expect(printed.indexOf('\x1bt\x11')).toBeLessThan(printed.indexOf('Main'.toUpperCase()));
  });
});

describe('the receipt', () => {
  it('puts every amount hard against the right margin', () => {
    const lines = visibleLines(receipt());

    for (const label of ['Subtotal', 'Service 10%', 'TOTAL']) {
      const line = lines.find((l) => l.includes(label));
      expect(line).toBeDefined();
      expect(line!).toHaveLength(ROLL_WIDTH);
    }
    // The summary merges the figure columns, so a total with its currency fits.
    const total = lines.find((l) => l.includes('TOTAL'))!;
    expect(total.split('│')).toHaveLength(4);
    expect(total.split('│')[2].trim()).toBe('48.40 TMT');
  });

  it('never runs a line past the width of the roll', () => {
    const lines = visibleLines(
      receipt({
        items: [
          {
            name: 'Grilled chicken with roasted vegetables and garlic sauce',
            quantity: 3,
            unitPrice: '120.00',
            totalPrice: '360.00',
            details: ['Extra: an unusually long modifier name that will not fit'],
          },
        ],
        subtotal: '360.00',
        total: '396.00',
      }),
    );

    for (const line of lines) {
      expect(line.length).toBeLessThanOrEqual(ROLL_WIDTH);
    }
  });

  it('rules the items into a real table', () => {
    const lines = visibleLines(receipt());
    const heading = lines.find((l) => l.includes('Item'))!;
    const row = lines.find((l) => l.includes('Lemonade'))!;

    // Top, header rule, the merge into the summary, and the bottom.
    expect(lines).toContain('┌─────────────────────┬─────┬────────┬─────────┐');
    expect(lines.some((l) => l.startsWith('├') && l.includes('┼'))).toBe(true);
    expect(lines.some((l) => l.startsWith('└'))).toBe(true);

    // Every vertical lines up, on the heading and on the row alike.
    const bars = (line: string) =>
      [...line].map((c, i) => (c === '│' ? i : -1)).filter((i) => i >= 0);
    expect(bars(row)).toEqual(bars(heading));
    expect(bars(row)).toHaveLength(5);
  });

  it('rules between one item and the next, but not before the first', () => {
    // An item can run to several lines, so without a rule two of them read as
    // one — and a rule under the heading followed by another would print as a
    // double line with an empty row between.
    const lines = visibleLines(
      receipt({
        items: [
          { name: 'Lemonade', quantity: 2, unitPrice: '22.00', totalPrice: '44.00', details: [] },
          { name: 'Espresso', quantity: 1, unitPrice: '18.00', totalPrice: '18.00', details: [] },
        ],
      }),
    );

    const divider = '├─────────────────────┼─────┼────────┼─────────┤';
    const at = (text: string) => lines.findIndex((l) => l.includes(text));

    // One under the heading, one between the two items — and no more.
    expect(lines.filter((l) => l === divider)).toHaveLength(2);
    expect(at('Lemonade')).toBe(at('Item') + 2);
    expect(lines[at('Espresso') - 1]).toBe(divider);
  });

  it('closes the gap between rows so the verticals join up', () => {
    // At the default spacing the printer leaves dots between rows and every
    // vertical prints as a dash. The tight spacing is set for the table only:
    // a double-height line elsewhere needs the room the default gives it.
    const printed = receipt();
    const tight = printed.indexOf('\x1b3\x18');
    const restored = printed.indexOf('\x1b2');

    expect(tight).toBeGreaterThan(-1);
    expect(tight).toBeLessThan(printed.indexOf('┌'));
    expect(restored).toBeGreaterThan(printed.indexOf('┘'));
  });

  it('rules between the summary figures too', () => {
    // Subtotal, discount and service are three things a guest checks
    // separately; sharing one open cell read as a single block.
    const lines = visibleLines(receipt({ discountTotal: '5.00' }));
    const divider = '├─────────────────────┼────────────────────────┤';
    const at = (text: string) => lines.findIndex((l) => l.includes(text));

    for (const label of ['Discount', 'Service 10%', 'TOTAL']) {
      expect(lines[at(label) - 1]).toBe(divider);
    }
    // ...but not above the first, which already follows the merge rule.
    expect(lines[at('Subtotal') - 1]).toContain('┴');
  });

  it('leaves out the rule for a figure that is not charged', () => {
    const lines = visibleLines(receipt({ discountTotal: '0.00' }));
    const divider = '├─────────────────────┼────────────────────────┤';
    // Subtotal, service, total: two dividers between the three, no orphan.
    expect(lines.filter((l) => l === divider)).toHaveLength(2);
  });

  it('right-aligns each figure in its own column', () => {
    const lines = visibleLines(receipt());
    const row = lines.find((l) => l.includes('Lemonade'))!;
    const cells = row.split('│').slice(1, -1);

    expect(cells).toHaveLength(4);
    expect(cells[0].trim()).toBe('Lemonade');
    expect(cells[1].trim()).toBe('2');
    expect(cells[2].trim()).toBe('22.00');
    expect(cells[3].trim()).toBe('44.00');
    // Right-aligned means one space of padding after the figure, no more.
    for (const money of cells.slice(1)) expect(money.endsWith(' ')).toBe(true);
  });

  it('carries the unit price for every line, not only the multiples', () => {
    // In a table the column has to be filled or the figures below it shift.
    const single = receipt({
      items: [
        { name: 'Lemonade', quantity: 1, unitPrice: '22.00', totalPrice: '22.00', details: [] },
      ],
    });
    const row = visibleLines(single).find((l) => l.includes('Lemonade'))!;
    expect(row).toContain('22.00');
    expect(row).toHaveLength(ROLL_WIDTH);
  });

  it('keeps the frame square when a name has to wrap', () => {
    const lines = visibleLines(
      receipt({
        items: [
          {
            name: 'Grilled chicken with roasted vegetables',
            quantity: 3,
            unitPrice: '120.00',
            totalPrice: '360.00',
            details: ['Extra: an unusually long modifier name'],
          },
        ],
      }),
    );

    // Every framed line is the same width, wrapped continuations included.
    for (const line of lines.filter((l) => l.startsWith('│'))) {
      expect(line).toHaveLength(ROLL_WIDTH);
      expect(line.endsWith('│')).toBe(true);
    }
    // The figures stay on the first line of the item, not on its wrap.
    const wrapped = lines.find((l) => l.includes('vegetables'))!;
    expect(wrapped.split('│').slice(2, -1).every((c) => c.trim() === '')).toBe(true);
  });

  it('draws the box in characters the code page can print', () => {
    // The frame is drawn with PC866's box-drawing glyphs; anything outside the
    // code page would come out as '?' and the table would fall apart.
    for (const byte of encodeTicket(receipt())) {
      expect(byte).not.toBe(0x3f);
    }
  });

  it('names a discount and a service charge instead of folding them into the total', () => {
    const printed = receipt({ discountTotal: '5.00' });
    expect(printed).toContain('Discount');
    expect(printed).toContain('-5.00');
    expect(printed).toContain('Service 10%');
  });

  it('leaves out lines that would read as zero', () => {
    const printed = receipt({ serviceCharge: '0.00', discountTotal: '0.00' });
    expect(printed).not.toContain('Discount');
    expect(printed).not.toContain('Service');
  });

  it('gives the courier a number to call, on a delivery bill', () => {
    const printed = receipt({
      deliveryAddress: 'Ashgabat, Garassyzlyk shayoly 145',
      customerPhone: '+99363310313',
    });
    expect(printed).toContain('Phone: +99363310313');
    expect(printed).toContain('Garassyzlyk');
  });

  it('does not print a phone back at a guest sitting in the room', () => {
    expect(receipt()).not.toContain('Phone');
  });

  it('wraps a delivery address rather than cutting it short', () => {
    const printed = receipt({
      deliveryAddress: 'Ashgabat, Garassyzlyk shayoly 145, flat 12, second entrance',
    });
    for (const line of visibleLines(printed)) {
      expect(line.length).toBeLessThanOrEqual(ROLL_WIDTH);
    }
    expect(printed).toContain('second entrance');
  });

  it('starts printing at the first line, with no blank paper above it', () => {
    // Setup bytes joined as their own lines cost one blank line each; three of
    // them once stacked above the branch name.
    expect(visibleLines(receipt())[0]).toBe('MAIN BRANCH');
  });

  it('leaves no blank line where a command was', () => {
    const lines = visibleLines(receipt());
    // The only empty entry is the one the trailing feed sits on.
    expect(lines.slice(0, -1).filter((l) => l.length === 0)).toEqual([]);
  });

  it('feeds past the blade before cutting, and then some for a bottom margin', () => {
    expect(receipt().endsWith('\x1bd\x08\x1bm')).toBe(true);
  });
});

describe('the kitchen ticket', () => {
  const ticket = buildTicket({
    stationName: 'Bar',
    orderNumber: 11,
    lang: 'en',
    tableLabel: 'Table 3',
    items: [
      { name: 'Lemonade', quantity: 2, details: ['no ice'], note: 'for the child' },
      { name: 'Espresso', quantity: 1, details: [], note: null },
    ],
  });

  it('leads with the short number, then where it goes — not the station', () => {
    const lines = visibleLines(ticket);
    expect(ticket).not.toContain('BAR');
    expect(lines[0]).toBe('#11');
    expect(lines[1]).toBe('Table: Table 3');
    // Left, tall and bold, normal width (Lounge Bar, 6 Dec 2026).
    expect(ticket).toContain('\x1ba0\x1d!\x11\x1bE1#11');
    expect(ticket).toContain('\x1d!\x01\x1bE1Table: Table 3');
  });

  it('prints the table without its hall — the kitchen wants the table only', () => {
    const lines = visibleLines(buildTicket({ stationName: 'Kitchen', orderNumber: 11, lang: 'ru', tableLabel: 'Зал 2 / Кабина 1', items: [] }));
    expect(lines[1]).toBe('Стол: Кабина 1');
  });

  it('prints the time and then the date on one tall line', () => {
    const lines = visibleLines(ticket);
    expect(lines[2]).toMatch(/^Time: \d{2}:\d{2} \d{2}\.\d{2}\.\d{4}$/);
  });

  it('prints the date as dd.MM.yyyy in local time, on cancel tickets too', () => {
    jest.useFakeTimers({ now: new Date(2026, 11, 8, 9, 5) });
    try {
      const fresh = visibleLines(buildTicket({ stationName: 'Kitchen', orderNumber: 11, lang: 'en', items: [] }));
      expect(fresh).toContain('Time: 09:05 08.12.2026');
      const cancel = visibleLines(
        buildCancelTicket({ stationName: 'Kitchen', orderNumber: 11, lang: 'en', itemName: 'Plov', quantity: 1, reason: 'x' }),
      );
      expect(cancel).toContain('Time: 09:05 08.12.2026');
    } finally {
      jest.useRealTimers();
    }
  });

  it('carries no prices — a cook has no use for them', () => {
    for (const line of visibleLines(ticket)) {
      expect(line).not.toMatch(/\d\.\d{2}$/);
    }
    expect(ticket).not.toContain('TMT');
  });

  it('печатает блюда таблицей: название слева, количество справа', () => {
    const lines = visibleLines(ticket);
    const row = (text: string) => lines.find((l) => l.includes(text)) ?? '';
    // Расул, 21 дек 2026: количество справа, а не перед названием.
    expect(row('Lemonade')).toMatch(/^│ Lemonade +│ +2 │$/);
    expect(row('Espresso')).toMatch(/^│ Espresso +│ +1 │$/);
    // Шапка называет колонки, иначе одинокая цифра справа ни о чём не говорит.
    expect(row('Qty')).toMatch(/^│ Item +│ +Qty │$/);
    expect(lines.some((l) => l.startsWith('┌'))).toBe(true);
    expect(lines.some((l) => l.startsWith('└'))).toBe(true);
  });

  it('строка блюда вдвое выше и той же ширины', () => {
    // Расул, 16 дек 2026: на кухонных станциях названия слишком мелкие.
    // `GS ! 1` — высота, не ширина, поэтому вертикали таблицы совпадают со
    // строками обычной высоты над ними и под ними.
    const tall = ticket
      .split('\n')
      .find((l) => l.includes('Lemonade'));
    expect(tall?.startsWith('\x1d!\x01')).toBe(true);
    expect(tall?.endsWith('\x1d!\x00')).toBe(true);
    const bare = tall!.replace(/\x1d!./g, '');
    const name = ticket.split('\n').find((l) => l.includes('Espresso'))!;
    expect(bare.length).toBe(name.replace(/\x1d!./g, '').length);
    // И по-прежнему не жирные (Lounge Bar, 6 дек 2026).
    expect(ticket).not.toContain('\x1bE1│ Lemonade');
  });

  /// Крупный шрифт в декабре уже пробовали и отказались: он удваивал и
  /// ширину, и длинные названия уезжали на вторую строку. Высота ширину не
  /// трогает, и тест держит это свойство.
  it('длинное название остаётся на одной строке: ширина не изменилась', () => {
    const long = buildTicket({
      stationName: 'Кухня',
      orderNumber: 12,
      lang: 'ru',
      items: [
        {
          name: 'Плов по-узбекски с бараниной',
          quantity: 1,
          details: [],
          note: null,
        },
      ],
    });
    const row = visibleLines(long).find((l) => l.includes('Плов')) ?? '';
    expect(row).toMatch(/^│ Плов по-узбекски с бараниной +│ +1 │$/);
  });

  /// Состав и пожелание остаются мелкими: повар ищет глазами блюдо, а
  /// подробности читает, уже найдя его.
  it('состав и пожелание гостя мелкие, как были', () => {
    const lines = visibleLines(ticket);
    expect(lines.find((l) => l.includes('no ice'))).toMatch(
      /^│ {3}no ice +│ +│$/,
    );
    // Пожелание жирное — единственное, что повар не должен пропустить.
    expect(ticket).toContain('\x1bE1   ! for the child');
    // И без высоких букв: мелким, как состав.
    expect(ticket).not.toContain('\x1d!\x01│   no ice');
  });

  it('beeps the kitchen printer once the ticket is out (Lounge Bar, 6 Dec 2026)', () => {
    expect(ticket).toContain('\x1bB\x03\x02\x1bd');
  });

  it('divides one dish from the next, so two never read as one', () => {
    const lines = visibleLines(ticket);
    const note = lines.findIndex((l) => l.includes('for the child'));
    expect(lines[note + 1]).toMatch(/^├─+┼─+┤$/);
    const espresso = lines.findIndex((l) => l.includes('Espresso'));
    expect(lines[espresso + 1]).toMatch(/^└─+┴─+┘$/);
  });

  it('keeps options and notes under their dish, indented', () => {
    const lines = visibleLines(ticket);
    const at = (text: string) => lines.findIndex((l) => l.includes(text));
    expect(at('no ice')).toBe(at('Lemonade') + 1);
    expect(at('! for the child')).toBe(at('no ice') + 1);
    expect(at('Espresso')).toBeGreaterThan(at('! for the child'));
    // Отступ внутри ячейки названия, а не от края бумаги.
    expect(lines[at('no ice')]).toContain('│   no ice');
  });

  it('carries the order-wide note, which never used to reach the kitchen', () => {
    const printed = buildTicket({
      stationName: 'Bar',
      orderNumber: 11,
      lang: 'en',
      orderNote: 'serve everything together',
      items: [{ name: 'Lemonade', quantity: 1, details: [], note: null }],
    });
    const lines = visibleLines(printed);
    expect(lines).toContain('! serve everything together');
    expect(lines.indexOf('! serve everything together')).toBeGreaterThan(
      lines.indexOf('1 Lemonade'),
    );
  });

  it('leaves the note out when there is none', () => {
    expect(visibleLines(ticket).some((l) => l.startsWith('! '))).toBe(false);
  });

  it('puts where a dish came from under it', () => {
    const printed = buildTicket({
      stationName: 'Grill',
      orderNumber: 12,
      lang: 'en',
      items: [
        {
          name: 'Cheeseburger',
          quantity: 1,
          context: 'Business Lunch - Main',
          details: [],
          note: null,
        },
      ],
    });
    const lines = visibleLines(printed);
    const row = lines.findIndex((l) => l.includes('Cheeseburger'));
    // Normal letters keep the full width, so the context fits on one line.
    expect(lines[row + 1]).toMatch(/^│ {3}\(Business Lunch - Main\) +│ +│$/);
  });

  it('prints the short public number once the running one passes 100', () => {
    const late = buildTicket({
      stationName: 'Bar',
      orderNumber: 2318,
      lang: 'en',
      items: [{ name: 'Tea', quantity: 1, details: [], note: null }],
    });
    expect(visibleLines(late)[0]).toBe('#18');
    expect(late).not.toContain('2318');
  });

  it('cancels the printer\'s Chinese mode before any text', () => {
    expect(ticket.indexOf('\x1c.')).toBeGreaterThanOrEqual(0);
    expect(ticket.indexOf('\x1c.')).toBeLessThan(ticket.indexOf('#11'));
  });
});

describe('the amend and cancel tickets', () => {
  it('says plainly that a cancel is not an order', () => {
    const printed = buildCancelTicket({
      stationName: 'Grill',
      orderNumber: 12,
      lang: 'en',
      tableLabel: 'Table 1',
      itemName: 'Steak',
      quantity: 1,
      reason: 'guest changed their mind',
      note: null,
    });

    expect(printed).toContain('** CANCEL **');
    expect(printed).toContain('DO NOT MAKE');
    expect(printed).toContain('guest changed their mind');
  });

  it('prints the amended line as it stands now, and what it was', () => {
    const printed = buildAmendTicket({
      stationName: 'Grill',
      orderNumber: 12,
      lang: 'en',
      itemName: 'Steak',
      wasQuantity: 1,
      nowQuantity: 3,
      details: ['medium rare'],
      note: null,
    });

    expect(printed).toContain('** CHANGED **');
    expect(printed).toContain('3 Steak');
    expect(printed).toContain('WAS:');
    expect(printed).toContain('1 Steak');
    expect(printed).toContain('Quantity: 1 -> 3');
    expect(printed).toContain('REPLACES THE EARLIER TICKET');
  });

  // Lounge, 10 Dec 2026: the cook could not tell what had changed.
  it('shows the line as it was and as it is now, in full, and lists every difference', () => {
    const printed = buildAmendTicket({
      stationName: 'Кухня',
      orderNumber: 12,
      lang: 'ru',
      tableLabel: '5',
      itemName: 'Бургер (средний)',
      wasQuantity: 2,
      nowQuantity: 3,
      details: ['+ бекон'],
      note: null,
      was: { name: 'Бургер (большой)', quantity: 2, details: ['+ сыр'], note: 'без лука' },
      portion: { was: 'большой', now: 'средний' },
    });
    const text = printed;
    const wasAt = text.indexOf('БЫЛО:');
    const nowAt = text.indexOf('СТАЛО - ГОТОВИТЬ:');
    expect(wasAt).toBeGreaterThan(-1);
    expect(nowAt).toBeGreaterThan(wasAt);
    expect(text.slice(wasAt, nowAt)).toContain('2 Бургер (большой)');
    expect(text.slice(wasAt, nowAt)).toContain('+ сыр');
    expect(text.slice(wasAt, nowAt)).toContain('без лука');
    expect(text.slice(nowAt)).toContain('3 Бургер (средний)');
    expect(text).toContain('Что изменилось:');
    expect(text).toContain('Количество: 2 -> 3');
    expect(text).toContain('Порция: большой -> средний');
    expect(text).toContain('Убрали: сыр');
    expect(text).toContain('Добавили: бекон');
    expect(text).toContain('Комментарий: «без лука» -> нет');
    expect(text).toContain('Стол: 5');
  });
});

describe('printer status', () => {
  // Captured off a real printer: the same four DLE EOT replies with the cover
  // shut and then open.
  const SHUT = [0x16, 0x12, 0x12, 0x12];
  const OPEN = [0x1e, 0x36, 0x12, 0x72];

  it('reads a healthy printer as ready', () => {
    expect(decodeStatus(SHUT)).toEqual({
      statusKnown: true,
      online: true,
      coverOpen: false,
      paperOut: false,
      paperLow: false,
      cutterError: false,
    });
  });

  it('reads an open cover, which also reports no paper', () => {
    const status = decodeStatus(OPEN);
    expect(status.coverOpen).toBe(true);
    expect(status.paperOut).toBe(true);
    expect(status.online).toBe(false);
    expect(status.cutterError).toBe(false);
  });

  it('names the cover, not the paper, when both are reported', () => {
    // Lifting the lid takes the paper off the sensor; telling someone to load
    // paper when the lid is up sends them after the wrong thing.
    expect(blockingFault({ reachable: true, ...decodeStatus(OPEN) })).toBe('cover open');
  });

  it('sees an empty roll with the cover down', () => {
    const status = decodeStatus([0x16, 0x12, 0x12, 0x72]);
    expect(status.paperOut).toBe(true);
    expect(status.coverOpen).toBe(false);
    expect(blockingFault({ reachable: true, ...status })).toBe('out of paper');
  });

  it('warns on a roll running low without blocking the print', () => {
    const status = decodeStatus([0x16, 0x12, 0x12, 0x1e]);
    expect(status.paperLow).toBe(true);
    expect(status.paperOut).toBe(false);
    expect(blockingFault({ reachable: true, ...status })).toBeNull();
  });

  it('admits when a printer answered nothing rather than guessing', () => {
    const status = decodeStatus([]);
    expect(status.statusKnown).toBe(false);
    // Nothing known is not a reason to hold the ticket back — the old
    // write-and-hope behaviour is still the best available.
    expect(blockingFault({ reachable: true, ...status })).toBeNull();
  });

  it('treats a printer that cannot be reached as a fault', () => {
    expect(
      blockingFault({ reachable: false, ...decodeStatus([]), error: 'ECONNREFUSED' }),
    ).toBe('ECONNREFUSED');
  });
});

describe('the language a printer prints in', () => {
  const inRussian = () =>
    visibleLines(receipt({ lang: 'ru', discountTotal: '5.00' }));

  it('translates the words the ticket owns', () => {
    const lines = inRussian();
    const at = (text: string) => lines.find((l) => l.includes(text));

    expect(at('Заказ #11')).toBeDefined();
    expect(at('Наименование')).toBeDefined();
    expect(at('Подытог')).toBeDefined();
    expect(at('Скидка')).toBeDefined();
    expect(at('Обслуживание 10%')).toBeDefined();
    expect(at('ИТОГО')).toBeDefined();
    expect(at('Спасибо!')).toBeDefined();
  });

  it('keeps the frame square once the words are longer', () => {
    // 'Наименование' is half again as long as 'Item', and every heading has to
    // stay inside its column or the table falls apart.
    for (const line of inRussian().filter((l) => l.startsWith('│') || l.startsWith('┌'))) {
      expect(line).toHaveLength(ROLL_WIDTH);
    }
  });

  it('leaves the item names alone — they come off the order', () => {
    expect(inRussian().some((l) => l.includes('Lemonade'))).toBe(true);
  });

  it('prints Turkmen where the station is set to it', () => {
    const printed = buildTicket({
      stationName: 'Bar',
      orderNumber: 11,
      lang: 'tm',
      orderType: 'TAKEAWAY',
      items: [{ name: 'Limonad', quantity: 1, details: [], note: null }],
    });
    expect(printed).toContain('ÖZI BILEN');
  });
});

describe('names as they were ordered', () => {
  const line = {
    nameSnapshot: 'Chocolate Cake',
    nameRuSnapshot: 'Шоколадный торт',
    nameTmSnapshot: 'Şokolad torty',
  };

  it('gives each language its own name', () => {
    expect(named(line, 'en')).toBe('Chocolate Cake');
    expect(named(line, 'ru')).toBe('Шоколадный торт');
    expect(named(line, 'tm')).toBe('Şokolad torty');
  });

  it('falls back where a translation is missing from the menu', () => {
    expect(named({ nameSnapshot: 'Cake', nameRuSnapshot: null }, 'ru')).toBe('Cake');
    expect(named({ nameSnapshot: 'Cake', nameRuSnapshot: '  ' }, 'ru')).toBe('Cake');
  });

  it('falls back on a row written before the other languages were kept', () => {
    // The columns are nullable for exactly this: orders taken before the
    // migration have only the one name.
    expect(named({ nameSnapshot: 'Cake' }, 'tm')).toBe('Cake');
  });
});

describe('where the order is going', () => {
  const kitchen = (
    overrides: Partial<Parameters<typeof buildTicket>[0]> = {},
  ) =>
    buildTicket({
      stationName: 'Hot line',
      orderNumber: 7,
      lang: 'ru',
      items: [{ name: 'Plov', quantity: 1, details: [], note: null }],
      ...overrides,
    });

  it('says DELIVERY on the kitchen ticket of a courier order', () => {
    expect(kitchen({ orderType: 'DELIVERY' })).toContain('ДОСТАВКА');
  });

  it('names the table when the plate goes to one, and the type when it does not', () => {
    // The table is the answer to "where": a cook who reads «Стол: 3» knows it
    // is the hall (Lounge Bar, 6 Dec 2026). With no table the type says
    // takeaway or delivery.
    expect(visibleLines(kitchen({ orderType: 'DINE_IN', tableLabel: 'Стол 3' }))[1]).toBe(
      'Стол: Стол 3',
    );
    expect(visibleLines(kitchen({ orderType: 'TAKEAWAY' }))[1]).toBe('С СОБОЙ');
  });

  it('tells takeaway apart from delivery', () => {
    expect(kitchen({ orderType: 'TAKEAWAY' })).toContain('С СОБОЙ');
  });

  it('prints the type in the printer\'s own language', () => {
    expect(kitchen({ lang: 'en', orderType: 'DELIVERY' })).toContain('DELIVERY');
    expect(kitchen({ lang: 'tm', orderType: 'DELIVERY' })).toContain('ELTIP BERMEK');
  });

  it('leaves the ticket as it was when nobody said', () => {
    const printed = kitchen();
    expect(printed).not.toContain('**');
  });
});

describe('how a branch dresses its bill', () => {
  it('prints the slogan between the name and the order', () => {
    const lines = visibleLines(
      receipt({ design: { slogan: 'Fresh every morning' } }),
    );
    const name = lines.findIndex((line) => line.includes('MAIN BRANCH'));
    const slogan = lines.findIndex((line) => line.includes('Fresh every morning'));
    const order = lines.findIndex((line) => line.includes('#11'));

    expect(slogan).toBeGreaterThan(name);
    expect(slogan).toBeLessThan(order);
  });

  it('wraps a long slogan instead of letting the roll cut it', () => {
    const slogan =
      'Open from seven in the morning until midnight, every day of the week';
    const lines = visibleLines(receipt({ design: { slogan } }));

    for (const line of lines) expect(line.length).toBeLessThanOrEqual(ROLL_WIDTH);
    // Every word survives the wrap, which is the point of wrapping.
    const printed = lines.join(' ');
    for (const word of slogan.split(' ')) expect(printed).toContain(word);
  });

  /// A double-size line is half as many characters wide. Wrapped against the
  /// full roll it would run off the paper — the printer does not know the
  /// text was meant to fit.
  it('wraps a double-size slogan against half the roll', () => {
    const lines = visibleLines(
      receipt({
        design: {
          slogan: 'Fresh every morning and every evening too',
          styles: { slogan: { size: 'BIG' } },
        },
      }),
    ).filter((line) => line.includes('Fresh') || line.includes('evening'));

    expect(lines.length).toBeGreaterThan(1);
    for (const line of lines) {
      expect(line.trim().length).toBeLessThanOrEqual(Math.floor(ROLL_WIDTH / 2));
    }
  });

  it('puts the address and phone under the name', () => {
    const lines = visibleLines(
      receipt({ design: { address: 'Garassyzlyk 12', phone: '+993 12 000000' } }),
    );
    expect(lines.some((line) => line.includes('Garassyzlyk 12'))).toBe(true);
    expect(lines.some((line) => line.includes('+993 12 000000'))).toBe(true);
  });

  /// Each has its own field in the console, so each is its own block: a
  /// phone loud enough to read across a counter should not drag the street
  /// address up with it.
  it('styles the address and the phone apart from each other', () => {
    const bill = composeReceipt({
      branchName: 'Main Branch',
      orderNumber: 11,
      lang: 'en',
      items: [
        { name: 'Lemonade', quantity: 1, unitPrice: '22.00', totalPrice: '22.00', details: [] },
      ],
      subtotal: '22.00',
      discountTotal: '0.00',
      serviceCharge: '0.00',
      serviceChargePercent: 0,
      total: '22.00',
      currency: 'TMT',
      design: {
        address: 'Garassyzlyk 12',
        phone: '+993 12 000000',
        styles: { phone: { bold: true, size: 'TALL' } },
      },
    });
    const lines = renderPreview(bill.ticket, bill.elements);

    const address = lines.find((line) => line.element === 'address');
    const phone = lines.find((line) => line.element === 'phone');

    expect(address).toMatchObject({ bold: false, size: 'NORMAL' });
    expect(phone).toMatchObject({ bold: true, size: 'TALL' });
    expect(address?.text).toContain('Garassyzlyk 12');
    expect(phone?.text).toContain('+993 12 000000');
  });

  /// Two sign-offs read as a mistake, so the branch's own replaces the
  /// built-in one rather than joining it.
  it('lets the branch sign off in its own words, instead of the stock thanks', () => {
    const lines = visibleLines(receipt({ design: { footer: 'See you soon' } }));
    expect(lines.some((line) => line.includes('See you soon'))).toBe(true);
    expect(lines.some((line) => line.includes('Thank you'))).toBe(false);
  });

  it('keeps the stock thanks when the branch has written nothing', () => {
    const lines = visibleLines(receipt({ design: {} }));
    expect(lines.some((line) => line.toLowerCase().includes('thank'))).toBe(true);
  });

  it('drops the QR when the branch has turned it off', () => {
    const on = receipt({ qrUrl: 'https://example.test/claim/1' });
    const off = receipt({
      qrUrl: 'https://example.test/claim/1',
      design: { showQr: false },
    });

    expect(on).toContain('Skanla we bonus topla');
    expect(off).not.toContain('Skanla we bonus topla');
  });

  /// The slogan arrives from a console field. It goes through the same
  /// sanitiser as a guest's dish note: a receipt must not be a way to send
  /// the printer a cut, a drawer-open or a page feed.
  it('will not let a slogan smuggle printer commands', () => {
    const ticket = receipt({ design: { slogan: 'Hi\x1bmthere\x1bd\x08' } });

    // Control bytes are replaced by spaces rather than dropped: the words
    // stay where the author put them, and nothing reaches the printer as a
    // command. \x1bm is the cut — a slogan that could cut the paper mid-bill
    // would be a way to lose every receipt after it.
    expect(ticket).toContain('Hi mthere');
    expect(ticket.split('\n').some((line) => line.includes('there\x1bd'))).toBe(false);
  });
});

describe('the preview the console shows', () => {
  it('reports the styling the paper will carry, not the reset after it', () => {
    const lines = renderPreview(
      receipt({ design: { slogan: 'Hello', styles: { slogan: { size: 'TALL' } } } }),
    );

    const name = lines.find((line) => line.text.includes('MAIN BRANCH'));
    expect(name).toMatchObject({ size: 'BIG', bold: true, align: 'center' });

    const slogan = lines.find((line) => line.text === 'Hello');
    expect(slogan).toMatchObject({ size: 'TALL', align: 'center' });
  });

  it('shows the table rules as the ink they are, at full width', () => {
    const lines = renderPreview(receipt());
    const framed = lines.filter((line) => line.text.startsWith('│'));

    expect(framed.length).toBeGreaterThan(0);
    for (const line of framed) expect(line.text).toHaveLength(ROLL_WIDTH);
  });

  it('marks the QR block instead of printing its bytes', () => {
    const lines = renderPreview(receipt({ qrUrl: 'https://example.test/claim/1' }));
    const qr = lines.filter((line) => line.qr);

    expect(qr).toHaveLength(1);
    expect(lines.every((line) => !line.text.includes('\x1d'))).toBe(true);
  });

  it('ends on the last words, not on the cutter feed', () => {
    const lines = renderPreview(receipt({ design: { footer: 'See you soon' } }));
    expect(lines[lines.length - 1].text).toBe('See you soon');
  });
});


/// Which block each line of the bill belongs to, and what it wears.
///
/// The console's design screen is built entirely on this: a manager taps a
/// line of the preview, and the block behind that line is what the switches
/// change. A line tagged with the wrong block means a switch that moves
/// something else.
describe('styling the bill block by block', () => {
  const dressed = (styles: ReceiptDesign['styles']) =>
    composeReceipt({
      branchName: 'Main Branch',
      orderNumber: 11,
      lang: 'en',
      tableLabel: 'Table 3',
      items: [
        { name: 'Lemonade', quantity: 2, unitPrice: '22.00', totalPrice: '44.00', details: [] },
      ],
      subtotal: '44.00',
      discountTotal: '0.00',
      serviceCharge: '4.40',
      serviceChargePercent: 10,
      total: '48.40',
      currency: 'TMT',
      design: { styles },
    });

  const preview = (styles: ReceiptDesign['styles']) => {
    const bill = dressed(styles);
    return renderPreview(bill.ticket, bill.elements);
  };

  const find = (lines: ReturnType<typeof preview>, element: string) =>
    lines.find((line) => line.element === element);

  /// The defaults are not neutral values — they are the bill as it printed
  /// before any of this existed. A branch that has never opened the screen
  /// must get byte-for-byte the same paper.
  it('prints the old bill exactly when nothing has been chosen', () => {
    expect(dressed(undefined).ticket).toBe(dressed({}).ticket);
    expect(dressed(undefined).ticket).toBe(receipt());
  });

  it('tags each line with the block it came from', () => {
    const lines = preview({});

    expect(find(lines, 'name')?.text).toContain('MAIN BRANCH');
    expect(find(lines, 'order')?.text).toContain('#11');
    expect(find(lines, 'total')?.text).toContain('48.40');
    expect(find(lines, 'items')?.text).toContain('Lemonade');
    expect(find(lines, 'summary')?.text).toContain('44.00');
    // The frame is structure, not a block: nothing about it is the
    // branch's to change, so it is tagged with nothing.
    expect(lines.find((line) => line.text.startsWith('┌'))?.element).toBeNull();
  });

  /// The complaint this was built for: on a small bill a bold total reads
  /// as shouting, and there was no way to turn it down.
  it('lets a branch take the weight off the total', () => {
    expect(find(preview({}), 'total')?.bold).toBe(true);

    const quiet = find(preview({ total: { bold: false } }), 'total');
    expect(quiet?.bold).toBe(false);
    expect(quiet?.text).toContain('48.40');

    // And it is gone from the bytes, not merely from the picture.
    expect(dressed({ total: { bold: false } }).ticket).not.toContain(
      '\x1bE1' + '│TOTAL',
    );
  });

  it('lets a branch put weight on a block that had none', () => {
    expect(find(preview({ items: { bold: true } }), 'items')?.bold).toBe(true);
    expect(find(preview({ stamp: { bold: true } }), 'stamp')?.bold).toBe(true);
  });

  /// Size inside the frame is not on offer. BIG halves the columns and TALL
  /// stretches `│` past the rules above and below, either way leaving a box
  /// that does not meet at its corners — so a size sent for a framed block
  /// is ignored rather than honoured into a broken bill.
  it('refuses to resize anything inside the frame', () => {
    expect(sizeIsFree('total')).toBe(false);
    expect(sizeIsFree('items')).toBe(false);
    expect(sizeIsFree('slogan')).toBe(true);

    const lines = preview({ total: { size: 'BIG' }, items: { size: 'TALL' } });
    expect(find(lines, 'total')?.size).toBe('NORMAL');
    expect(find(lines, 'items')?.size).toBe('NORMAL');

    for (const line of lines.filter((l) => l.text.startsWith('│'))) {
      expect(line.text).toHaveLength(ROLL_WIDTH);
    }
  });

  it('resizes the blocks that stand on their own', () => {
    expect(find(preview({ stamp: { size: 'TALL' } }), 'stamp')?.size).toBe('TALL');
    expect(find(preview({ order: { size: 'NORMAL' } }), 'order')?.size).toBe('NORMAL');
    expect(find(preview({ name: { size: 'NORMAL' } }), 'name')?.size).toBe('NORMAL');
  });

  /// Double-width characters fit half as many to the roll. A sign-off
  /// wrapped against the full width would run off the paper, and the
  /// manager would only find out on a guest's bill.
  it('wraps a double-size sign-off against half the roll', () => {
    const bill = composeReceipt({
      branchName: 'Main Branch',
      orderNumber: 11,
      lang: 'en',
      items: [
        { name: 'Lemonade', quantity: 1, unitPrice: '22.00', totalPrice: '22.00', details: [] },
      ],
      subtotal: '22.00',
      discountTotal: '0.00',
      serviceCharge: '0.00',
      serviceChargePercent: 0,
      total: '22.00',
      currency: 'TMT',
      design: {
        footer: 'Come back and see us again very soon indeed',
        styles: { footer: { size: 'BIG' } },
      },
    });
    const lines = renderPreview(bill.ticket, bill.elements).filter(
      (line) => line.element === 'footer',
    );

    expect(lines.length).toBeGreaterThan(1);
    for (const line of lines) {
      expect(line.text.trim().length).toBeLessThanOrEqual(Math.floor(ROLL_WIDTH / 2));
    }
  });

  /// The styling map is stored as free JSON. The DTO is what refuses a bad
  /// one; by the time it reaches here a stale key must cost the branch
  /// nothing at all.
  it('ignores a block name the bill does not have', () => {
    const odd = { subtotal: { bold: true } } as unknown as ReceiptDesign['styles'];
    expect(dressed(odd).ticket).toBe(dressed({}).ticket);
  });

  it('falls back a setting at a time, not a block at a time', () => {
    // Asking only for weight leaves the block's own size alone — the order
    // line is double-height by default and must stay that way.
    expect(styleOf({ styles: { order: { bold: true } } }, 'order')).toEqual({
      bold: true,
      size: 'TALL',
    });
  });
});


/// CP866 has no ä, ň, ö, ş, ü or ý, and the printer answers a character it
/// has no glyph for with a question mark. Guest text has always gone through
/// the sanitiser; the printer's own built-in words had not, and the Turkmen
/// ones came off the paper broken.
/// No single page the printer has holds everything the bill needs, so the
/// ticket uses two and says which as it goes. Before this, the Turkmen
/// letters were flattened on the way in — `Sag boluň!` printed as
/// `Sag bolun!` at best, and `Sag bolu?!` once the flattening was skipped.
describe('Turkmen on the roll', () => {
  const bytes = (ticket: string) => [...encodeTicket(ticket)];

  /// Finds a `ESC t n` and reports the n, so a test can say which page a
  /// character was printed from rather than just which byte it became.
  const pagesUsed = (ticket: string): number[] => {
    const out: number[] = [];
    const b = bytes(ticket);
    for (let i = 0; i + 2 < b.length; i++) {
      if (b[i] === 0x1b && b[i + 1] === 0x74) out.push(b[i + 2]);
    }
    return out;
  };

  it('prints the letters themselves, not the nearest English one', () => {
    // ň — the letter the stock Turkmen sign-off turns on.
    expect(bytes('ň')).toEqual([0x1b, 0x74, 18, 0xe5]);
    expect(bytes('äöşüý')).toEqual([
      0x1b, 0x74, 18, 0x84, 0x94, 0xad, 0x81, 0xec,
    ]);
  });

  it('prints the stock sign-off with its own letters', () => {
    const printed = bytes(receipt({ lang: 'tm' }));

    // 0x3f is '?', which is what an unknown character comes out as.
    expect(printed).not.toContain(0x3f);
    expect(printed).toContain(0xe5);
    expect(pagesUsed(receipt({ lang: 'tm' }))).toContain(18);
  });

  it('prints the kitchen banners the same way', () => {
    const cancelled = buildCancelTicket({
      stationName: 'Kitchen',
      orderNumber: 4,
      lang: 'tm',
      itemName: 'Cay',
      quantity: 1,
      reason: 'myhman pikirini uytgetdi',
      note: null,
    });

    expect(bytes(cancelled)).not.toContain(0x3f);
    expect(pagesUsed(cancelled)).toContain(18);
  });

  /// ASCII is the same byte in every page the printer has, so a run of
  /// Turkmen words costs one change and not one per accented letter.
  it('changes page once for a line, not once for a letter', () => {
    expect(pagesUsed('Her ertir täze nahar, süýtli kaşa')).toEqual([18]);
  });

  it('goes back only for what PC852 cannot print', () => {
    // PC866 for the rule it opens with, out to PC852 for the name — and it
    // stays there for the next rule, because both pages draw that at the
    // same byte. Only the Cyrillic brings it back.
    expect(pagesUsed('│ Şüle │ Кофе │')).toEqual([0x11, 18, 0x11]);
  });

  /// A Turkmen bill is mostly the ruled table, and a row of it would
  /// otherwise mean a page change at every cell wall.
  it('prints a whole framed row on one page', () => {
    // Opening on PC866, the way the ticket's own header leaves the printer.
    // That first entry is the header's; the row itself costs one change and
    // holds it to the end, rules and all.
    expect(pagesUsed('\x1bt\x11│ Şüle nahar │ 2 │ 24.00 │')).toEqual([
      0x11,
      18,
    ]);
  });

  /// The builder sets the page at the head of every ticket. Selecting it
  /// again on the first Cyrillic character would be three wasted bytes on
  /// every line of every receipt.
  it('does not re-select the page the builder already set', () => {
    expect(pagesUsed(receipt({ lang: 'ru' }))).toEqual([0x11]);
  });

  /// Russian is in PC866 and comes through untouched. The sanitiser is
  /// there for what no page carries, not for everything that is not
  /// English.
  it('leaves Russian alone', () => {
    expect(visibleLines(receipt({ lang: 'ru' })).join('\n')).toContain('Спасибо!');
  });

  it('still substitutes what neither page carries', () => {
    expect(bytes('漢')).toEqual([0x3f]);
    // Turkish, not Turkmen: flattened on the way in, so it never reaches
    // the encoder as anything but ASCII.
    expect(bytes(sanitize('ğ'))).toEqual([0x67]);
  });
});


/// Where the branch's own words sit on the roll.
///
/// One field apiece, two places they can print. A cafe that moves its phone
/// from the top to the bottom does not retype it, and a cafe that prints it
/// in both places cannot end up with two different numbers.
describe('putting the slogan, address and phone where the branch wants them', () => {
  const bill = (design: ReceiptDesign) => {
    const built = composeReceipt({
      branchName: 'Main Branch',
      orderNumber: 11,
      lang: 'en',
      items: [
        { name: 'Lemonade', quantity: 1, unitPrice: '22.00', totalPrice: '22.00', details: [] },
      ],
      subtotal: '22.00',
      discountTotal: '0.00',
      serviceCharge: '0.00',
      serviceChargePercent: 0,
      total: '22.00',
      currency: 'TMT',
      design,
    });
    return renderPreview(built.ticket, built.elements);
  };

  const words = {
    slogan: 'Fresh every morning',
    address: 'Garassyzlyk 12',
    phone: '+993 12 000000',
  };

  const at = (lines: ReturnType<typeof bill>, element: string) =>
    lines.findIndex((line) => line.element === element);

  it('prints all three under the name when nothing has been chosen', () => {
    const lines = bill(words);

    expect(at(lines, 'slogan')).toBeGreaterThan(-1);
    expect(at(lines, 'address')).toBeGreaterThan(-1);
    expect(at(lines, 'phone')).toBeGreaterThan(-1);
    expect(at(lines, 'sloganBottom')).toBe(-1);
    expect(at(lines, 'addressBottom')).toBe(-1);
    expect(at(lines, 'phoneBottom')).toBe(-1);
  });

  it('moves a block to the foot of the bill', () => {
    const lines = bill({
      ...words,
      placement: { phone: false, phoneBottom: true },
    });

    expect(at(lines, 'phone')).toBe(-1);
    const bottom = at(lines, 'phoneBottom');
    expect(bottom).toBeGreaterThan(-1);
    expect(lines[bottom].text).toContain('+993 12 000000');
    // Below the figures, which is what "at the bottom" has to mean.
    expect(bottom).toBeGreaterThan(at(lines, 'total'));
  });

  it('prints the same words in both halves when asked for both', () => {
    const lines = bill({ ...words, placement: { addressBottom: true } });

    const top = at(lines, 'address');
    const bottom = at(lines, 'addressBottom');
    expect(top).toBeGreaterThan(-1);
    expect(bottom).toBeGreaterThan(top);
    // The same field, so they cannot drift apart.
    expect(lines[top].text.trim()).toBe(lines[bottom].text.trim());
    // And set the same way. The table leaves the printer aligned left, and
    // the same words left at the foot of a bill they were centred above
    // read as two different addresses.
    expect(lines[bottom].align).toBe('center');
  });

  /// Centring is switched on for the block and off again after it. Left
  /// running, it would swallow the sign-off, which sets its own.
  it('puts the printer back to the left after the block', () => {
    const lines = bill({ ...words, placement: { addressBottom: true } });
    const footer = lines[lines.length - 1];

    expect(footer.text).toContain('Thank you');
    expect(footer.align).toBe('center');
  });

  it('prints nothing for a block turned off in both halves', () => {
    const lines = bill({ ...words, placement: { slogan: false } });

    expect(at(lines, 'slogan')).toBe(-1);
    expect(at(lines, 'sloganBottom')).toBe(-1);
    expect(lines.every((line) => !line.text.includes('Fresh every'))).toBe(true);
  });

  /// The two copies are separate blocks precisely so they can be set apart:
  /// a phone big enough to read across a counter at the foot of the bill,
  /// and the same number quietly under the name.
  it('styles the two copies apart from each other', () => {
    const lines = bill({
      ...words,
      placement: { phoneBottom: true },
      styles: { phoneBottom: { bold: true, size: 'TALL' } },
    });

    expect(lines[at(lines, 'phone')]).toMatchObject({ bold: false, size: 'NORMAL' });
    expect(lines[at(lines, 'phoneBottom')]).toMatchObject({ bold: true, size: 'TALL' });
  });

  it('leaves a block out when the branch has written no words for it', () => {
    const lines = bill({ placement: { phoneBottom: true } });

    expect(at(lines, 'phone')).toBe(-1);
    expect(at(lines, 'phoneBottom')).toBe(-1);
  });

  /// Only the six that move are ever absent. Everything else is structure or
  /// a figure the bill cannot be read without.
  it('will not let anything else be turned off', () => {
    expect(printsBlock(undefined, 'total')).toBe(true);
    expect(printsBlock({ placement: { total: false } }, 'total')).toBe(true);
    expect(printsBlock(undefined, 'sloganBottom')).toBe(false);
  });
});

describe('who is on the bill', () => {
  it('names the waiter and the cashier, under the time', () => {
    const lines = visibleLines(
      receipt({ waiterName: 'Jemal', cashierName: 'Selbi' }),
    );

    expect(lines).toContain('Waiter: Jemal');
    expect(lines).toContain('Cashier: Selbi');

    // Beside the stamp rather than at the foot: same kind of fact, and a guest
    // looking for a name should not have to read past their own total.
    const stamp = lines.findIndex((l) => /^\d\d\.\d\d\.\d{4} \d\d:\d\d$/.test(l));
    expect(stamp).toBeGreaterThanOrEqual(0);
    expect(lines[stamp + 1]).toBe('Waiter: Jemal');
    expect(lines[stamp + 2]).toBe('Cashier: Selbi');
  });

  it('a delivery carries the cashier alone', () => {
    const lines = visibleLines(
      receipt({ waiterName: null, cashierName: 'Selbi' }),
    );

    expect(lines).toContain('Cashier: Selbi');
    expect(lines.some((l) => l.startsWith('Waiter'))).toBe(false);
  });

  it('a name nobody filled in prints no label', () => {
    // Staff accounts may have no display name, and `Waiter:` with nothing
    // after it reads as a broken printer rather than a missing name.
    const lines = visibleLines(
      receipt({ waiterName: null, cashierName: null }),
    );

    expect(lines.some((l) => l.startsWith('Waiter'))).toBe(false);
    expect(lines.some((l) => l.startsWith('Cashier'))).toBe(false);
  });

  it('a name of nothing but spaces is no name', () => {
    const lines = visibleLines(
      receipt({ waiterName: '   ', cashierName: 'Selbi' }),
    );

    expect(lines.some((l) => l.startsWith('Waiter'))).toBe(false);
    expect(lines).toContain('Cashier: Selbi');
  });

  it('the labels print in the roll language', () => {
    const ru = visibleLines(
      receipt({ lang: 'ru', waiterName: 'Jemal', cashierName: 'Selbi' }),
    );
    expect(ru).toContain('Официант: Jemal');
    expect(ru).toContain('Кассир: Selbi');

    const tm = visibleLines(
      receipt({ lang: 'tm', waiterName: 'Jemal', cashierName: 'Selbi' }),
    );
    expect(tm).toContain('Ofisiant: Jemal');
    expect(tm).toContain('Kassir: Selbi');
  });

  it('a name the printer has no glyphs for is made printable', () => {
    // It arrives from a staff record, which nobody typed with a receipt roll
    // in mind.
    const lines = visibleLines(receipt({ cashierName: 'Şüle — Ğız' }));
    expect(lines).toContain('Cashier: Şüle - Giz');
  });

  it('a kitchen ticket carries no names', () => {
    // The rail knows who sent it, and every line of a ticket is read at a
    // glance across a hot kitchen.
    const lines = visibleLines(
      buildTicket({
        stationName: 'Grill',
        orderNumber: 11,
        lang: 'en',
        orderType: 'DINE_IN',
        items: [{ name: 'Lemonade', quantity: 2, details: [] }],
      }),
    );

    expect(lines.some((l) => l.startsWith('Waiter'))).toBe(false);
    expect(lines.some((l) => l.startsWith('Cashier'))).toBe(false);
  });

  it('names the promotion that took the money off', () => {
    const lines = visibleLines(
      receipt({
        discountTotal: '8.40',
        promotions: [{ nameSnapshot: '10% breakfast', discountAmount: '8.40' }],
      }),
    );

    expect(lines.some((l) => l.includes('10% breakfast') && l.includes('-8.40'))).toBe(true);
    // The vague word it replaced is gone, not printed beside it.
    expect(lines.some((l) => l.includes('Discount'))).toBe(false);
  });

  it('names the promotion in the language the bill prints in', () => {
    // The ledger keeps all three names the promotion had. A Russian bill used
    // to print the English one — "10% breakfast" on a receipt a guest reads
    // in Russian.
    const promotions = [
      {
        nameSnapshot: '10% breakfast',
        nameRuSnapshot: '10% завтрак',
        nameTmSnapshot: '10% ertirlik',
        discountAmount: '8.40',
      },
    ];

    const ru = visibleLines(receipt({ lang: 'ru', discountTotal: '8.40', promotions }));
    expect(ru.some((l) => l.includes('10% завтрак') && l.includes('-8.40'))).toBe(true);
    expect(ru.some((l) => l.includes('10% breakfast'))).toBe(false);

    const tm = visibleLines(receipt({ lang: 'tm', discountTotal: '8.40', promotions }));
    expect(tm.some((l) => l.includes('10% ertirlik'))).toBe(true);

    const en = visibleLines(receipt({ lang: 'en', discountTotal: '8.40', promotions }));
    expect(en.some((l) => l.includes('10% breakfast'))).toBe(true);
  });

  it('falls back to English when that language was never filled in', () => {
    // A cafe that only ever named its promotions in English must still get a
    // named line on a Russian bill — a blank one would be worse than the
    // wrong language.
    const lines = visibleLines(
      receipt({
        lang: 'ru',
        discountTotal: '8.40',
        promotions: [
          {
            nameSnapshot: '10% breakfast',
            nameRuSnapshot: null,
            nameTmSnapshot: null,
            discountAmount: '8.40',
          },
        ],
      }),
    );

    expect(lines.some((l) => l.includes('10% breakfast') && l.includes('-8.40'))).toBe(true);
  });

  it('falls back when the language was filled in with blanks', () => {
    const lines = visibleLines(
      receipt({
        lang: 'ru',
        discountTotal: '8.40',
        promotions: [
          { nameSnapshot: '10% breakfast', nameRuSnapshot: '   ', discountAmount: '8.40' },
        ],
      }),
    );

    expect(lines.some((l) => l.includes('10% breakfast'))).toBe(true);
  });

  it('a row written before the languages existed still prints its name', () => {
    // No such columns when it was written, so the payload has neither key.
    const lines = visibleLines(
      receipt({
        lang: 'ru',
        discountTotal: '8.40',
        promotions: [{ nameSnapshot: '10% breakfast', discountAmount: '8.40' }],
      }),
    );

    expect(lines.some((l) => l.includes('10% breakfast'))).toBe(true);
  });

  it('still says Discount for money no promotion explains', () => {
    // A cashier took five off by hand on top of the promotion. Both lines, so
    // the figures on the paper add up to the total on the paper.
    const lines = visibleLines(
      receipt({
        discountTotal: '13.00',
        promotions: [{ nameSnapshot: '10% breakfast', discountAmount: '8.00' }],
      }),
    );

    expect(lines.some((l) => l.includes('10% breakfast') && l.includes('-8.00'))).toBe(true);
    expect(lines.some((l) => l.includes('Discount') && l.includes('-5.00'))).toBe(true);
  });

  it('prints the same one line as before when no promotion applied', () => {
    const lines = visibleLines(receipt({ discountTotal: '5.00' }));

    expect(lines.filter((l) => l.includes('Discount'))).toHaveLength(1);
  });

});

/// A guest reading a receipt saw the kebab at its gross price and, somewhere
/// below, a lump marked "Discount". Nothing on the paper said which dish the
/// money had come off.
describe('what an offer took off a dish', () => {
  const linesOf = (overrides: Partial<Parameters<typeof buildReceipt>[0]>) =>
    visibleLines(receipt(overrides));

  it('prints under the dish, with the money in its column', () => {
    const text = linesOf({
      items: [
        {
          name: 'Lemonade',
          quantity: 2,
          unitPrice: '22.00',
          totalPrice: '44.00',
          details: [],
          discounts: [{ label: 'Drinks -20%', amount: '8.80' }],
        },
      ],
      subtotal: '44.00',
      discountTotal: '8.80',
      total: '39.60',
    });

    const offer = text.find((l) => l.includes('Drinks -20%'));
    expect(offer).toBeDefined();
    expect(offer).toContain('-8.80');
    // Under the dish it came off, not somewhere else on the roll.
    expect(text.indexOf(offer!)).toBeGreaterThan(
      text.findIndex((l) => l.includes('Lemonade')),
    );
  });

  it('leaves the dish price gross, so the column still adds up', () => {
    const text = linesOf({
      items: [
        {
          name: 'Lemonade',
          quantity: 2,
          unitPrice: '22.00',
          totalPrice: '44.00',
          details: [],
          discounts: [{ label: 'Drinks -20%', amount: '8.80' }],
        },
      ],
      subtotal: '44.00',
      discountTotal: '8.80',
      total: '39.60',
    });

    expect(text.some((l) => l.includes('Lemonade') && l.includes('44.00'))).toBe(true);
  });

  it('gives two offers on one dish a line each', () => {
    const text = linesOf({
      items: [
        {
          name: 'Lemonade',
          quantity: 2,
          unitPrice: '22.00',
          totalPrice: '44.00',
          details: [],
          discounts: [
            { label: 'Drinks -20%', amount: '8.80' },
            { label: 'Happy hour', amount: '2.00' },
          ],
        },
      ],
    });

    expect(text.filter((l) => l.includes('-8.80')).length).toBe(1);
    expect(text.filter((l) => l.includes('-2.00')).length).toBe(1);
  });

  it('prints nothing extra for a dish no offer reached', () => {
    const text = linesOf({});

    expect(text.some((l) => l.trim().startsWith('-'))).toBe(false);
  });

  it('счёт за одно время игры печатается без таблицы блюд', () => {
    // Бильярдная без кухни: компания отыграла час и ушла. Пустая таблица с
    // шапкой «Наименование / Кол / Цена» и «Подытог 0.00» на такой бумаге
    // читались как поломка принтера.
    const ticket = buildReceipt({
      branchName: 'Алтын Бильярд',
      orderNumber: 42,
      lang: 'ru',
      tableLabel: 'VIP 1',
      items: [],
      subtotal: '0.00',
      discountTotal: '0.00',
      serviceCharge: '0.00',
      serviceChargePercent: 0,
      services: [{ label: 'Время · VIP 1 · 1 ч', amount: '120.00' }],
      total: '120.00',
      currency: 'TMT',
    });

    expect(ticket).not.toContain('Подытог');
    expect(ticket).not.toContain('Наименование');
    expect(ticket).toContain('120.00');
    expect(ticket).toContain('VIP 1');
  });
});

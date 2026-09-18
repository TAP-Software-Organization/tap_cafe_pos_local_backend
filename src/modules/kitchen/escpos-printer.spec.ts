import {
  ROLL_WIDTH,
  named,
  blockingFault,
  decodeStatus,
  buildAmendTicket,
  buildCancelTicket,
  buildReceipt,
  buildTicket,
  encodeTicket,
  sanitize,
} from './escpos-printer';

/// Everything the printer acts on rather than prints, removed — what is left
/// is the ink on the paper, which is what these assertions are about.
function visibleLines(ticket: string): string[] {
  return ticket
    .replace(/\x1b@|\x1bt.|\x1bE.|\x1ba.|\x1bd.|\x1bm|\x1d!.|\x1c\.|\x1b3.|\x1b2/g, '')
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
    expect(sanitize('Şüle nahar')).toBe('Sule nahar');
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
    // 'Кофе' is 8 bytes in UTF-8 and 4 in the code page the printer is set to.
    const bytes = encodeTicket('Кофе');
    expect(bytes).toHaveLength(4);
    expect([...bytes]).toEqual([0x8a, 0xae, 0xe4, 0xa5]);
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

  it('leads with the station and the order', () => {
    expect(ticket).toContain('BAR');
    expect(ticket).toContain('Order #11');
    expect(ticket).toContain('Table 3');
  });

  it('carries no prices — a cook has no use for them', () => {
    // Money is the only thing this ticket right-aligns nothing of: no line
    // ends in an amount, and the currency never appears.
    for (const line of visibleLines(ticket)) {
      expect(line).not.toMatch(/\d\.\d{2}$/);
    }
    expect(ticket).not.toContain('TMT');
  });

  it('is a ruled table, like the bill', () => {
    const lines = visibleLines(ticket);
    const heading = lines.find((l) => l.includes('Item'))!;
    const row = lines.find((l) => l.includes('Lemonade'))!;

    expect(lines.some((l) => l.startsWith('┌'))).toBe(true);
    expect(lines.some((l) => l.startsWith('└'))).toBe(true);
    expect(row).toHaveLength(ROLL_WIDTH);
    // Quantity on the left, name on the right, verticals lining up.
    const bars = (line: string) =>
      [...line].map((c, i) => (c === '│' ? i : -1)).filter((i) => i >= 0);
    expect(bars(row)).toEqual(bars(heading));
    expect(bars(row)).toHaveLength(3);
    expect(row.split('│')[1].trim()).toBe('2x');
    expect(row.split('│')[2].trim()).toBe('Lemonade');
  });

  it('prints dish names at normal size, so one does not take two lines', () => {
    // Double height read well from a step back and pushed all but the shortest
    // names onto a second line. A name split in two is slower to read than a
    // smaller one that is not.
    expect(ticket).not.toContain('\x1d!\x012x Lemonade');
    for (const line of visibleLines(ticket).filter((l) => l.startsWith('│'))) {
      expect(line).toHaveLength(ROLL_WIDTH);
    }
  });

  it('keeps options and notes under their dish', () => {
    const lines = visibleLines(ticket);
    expect(lines.some((l) => l.includes('no ice'))).toBe(true);
    expect(lines.some((l) => l.includes('! for the child'))).toBe(true);
    // Indented in the name column, with the quantity cell left blank.
    const note = lines.find((l) => l.includes('! for the child'))!;
    expect(note.split('│')[1].trim()).toBe('');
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
    expect(lines.some((l) => l.includes('serve everything together'))).toBe(true);
    // In a row of its own spanning both columns, under the items.
    expect(lines.some((l) => l.includes('┴'))).toBe(true);
  });

  it('leaves the note row out when there is no note', () => {
    expect(visibleLines(ticket).some((l) => l.includes('Note:'))).toBe(false);
  });

  it('puts where a dish came from under it, in the name column', () => {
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

    // A cook makes the cheeseburger, not the business lunch: the dish is the
    // row, the combo an indented line under it.
    const lines = visibleLines(printed);
    const row = lines.find((l) => l.includes('Cheeseburger'))!;
    expect(row.split('│')[1].trim()).toBe('1x');
    expect(lines.some((l) => l.includes('(Business Lunch - Main)'))).toBe(true);
  });

  it('separates dishes so two do not read as one', () => {
    // An item can run to several rows, so without a rule two of them read as
    // one order line.
    const lines = visibleLines(ticket);
    const at = (text: string) => lines.findIndex((l) => l.includes(text));
    expect(lines[at('Espresso') - 1]!.startsWith('├')).toBe(true);
  });

  it('opens on the station name with no blank paper above it', () => {
    expect(visibleLines(ticket)[0]).toBe('BAR');
  });

  it('cancels the printer\'s Chinese mode before any text', () => {
    // Left on, the printer reads two high bytes as one glyph and a Cyrillic
    // name prints as Chinese.
    expect(ticket.indexOf('\x1c.')).toBeGreaterThanOrEqual(0);
    expect(ticket.indexOf('\x1c.')).toBeLessThan(ticket.indexOf('BAR'));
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
    expect(printed).toContain('3x Steak');
    expect(printed).toContain('(was 1x)');
    expect(printed).toContain('REPLACES THE EARLIER TICKET');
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
      items: [{ name: 'Limonad', quantity: 1, details: [], note: null }],
    });
    expect(printed).toContain('Sargyt #11');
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
    expect(kitchen({ orderType: 'DELIVERY' })).toContain('** ДОСТАВКА **');
  });

  it('says the hall when the plate goes to a table', () => {
    // An order with no table is not automatically a delivery, so the ticket
    // says which it is rather than leaving the pass to infer it.
    expect(kitchen({ orderType: 'DINE_IN', tableLabel: 'Стол 3' })).toContain('** В ЗАЛ **');
  });

  it('tells takeaway apart from delivery', () => {
    expect(kitchen({ orderType: 'TAKEAWAY' })).toContain('** С СОБОЙ **');
  });

  it('prints the type in the printer\'s own language', () => {
    expect(kitchen({ lang: 'en', orderType: 'DELIVERY' })).toContain('** DELIVERY **');
    expect(kitchen({ lang: 'tm', orderType: 'DELIVERY' })).toContain('** ELTIP BERMEK **');
  });

  it('leaves the ticket as it was when nobody said', () => {
    const printed = kitchen();
    expect(printed).not.toContain('**');
  });
});

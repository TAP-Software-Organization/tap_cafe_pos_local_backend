import {
  ROLL_WIDTH,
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
    .replace(/\x1b@|\x1bt.|\x1bE.|\x1ba.|\x1bd.|\x1bm|\x1d!.|\x1c\./g, '')
    .split('\n');
}

const receipt = (overrides: Partial<Parameters<typeof buildReceipt>[0]> = {}) =>
  buildReceipt({
    branchName: 'Main Branch',
    orderNumber: 11,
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
      const line = lines.find((l) => l.startsWith(label));
      expect(line).toBeDefined();
      expect(line!).toHaveLength(ROLL_WIDTH);
    }
    expect(lines.find((l) => l.startsWith('TOTAL'))!.endsWith('48.40 TMT')).toBe(true);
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

  it('keeps the price of a name too long to share its line', () => {
    const lines = visibleLines(
      receipt({
        items: [
          {
            name: 'Grilled chicken with roasted vegetables',
            quantity: 3,
            unitPrice: '120.00',
            totalPrice: '360.00',
            details: [],
          },
        ],
      }),
    );

    expect(lines.some((l) => l.trimEnd().endsWith('360.00'))).toBe(true);
  });

  it('shows the unit price only when there is more than one', () => {
    expect(receipt()).toContain('@ 22.00');

    const single = receipt({
      items: [
        { name: 'Lemonade', quantity: 1, unitPrice: '22.00', totalPrice: '22.00', details: [] },
      ],
    });
    expect(single).not.toContain('@ 22.00');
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

  it('sets every dish line double size so it reads off the rail', () => {
    expect(ticket).toContain('\x1d!\x112x Lemonade');
  });

  it('does not bold a dish line that is already double size — it prints muddy', () => {
    // The header stays bold: it is one short line and has to be found first.
    // A whole order of double-size bold names is what turned the ticket into
    // a slab.
    for (const name of ['2x Lemonade', '1x Espresso']) {
      expect(ticket).toContain('\x1d!\x11' + name);
      expect(ticket).not.toContain('\x1d!\x11\x1bE1' + name);
    }
  });

  it('keeps options and notes under their dish', () => {
    expect(ticket).toContain('   - no ice');
    expect(ticket).toContain('   ! for the child');
  });

  it('separates dishes so two do not read as one', () => {
    expect(ticket).toContain('-'.repeat(ROLL_WIDTH));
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

import { PNG } from 'pngjs';
import {
  NARROW_ROLL_WIDTH,
  ROLL_WIDTH,
  buildAmendTicket,
  buildCancelTicket,
  buildCourierTicket,
  buildMoveTicket,
  buildReceipt,
  buildTestPage,
  buildTicket,
  composeReceipt,
  renderPreview,
  rollColumns,
  type TicketLang,
} from './escpos-printer';
import { rasterize, rollDots } from './receipt-logo';

/// The 58 mm roll: 32 columns. Lounge Bar runs six of these beside six 80 mm
/// ones, and a ticket laid out for 48 breaks every line on them.

const strip = (line: string) =>
  line.replace(/\x1b@|\x1bt.|\x1bE.|\x1ba.|\x1bd.|\x1bm|\x1d!.|\x1c\.|\x1b3.|\x1b2/g, '');

/// How much of the roll a line takes: double-width text takes two columns a
/// character. A QR block is a picture and has no columns.
function paperWidthOf(raw: string): number {
  if (raw.includes('\x1d(k')) return 0;
  const text = strip(raw);
  return raw.includes('\x1d!\x11') ? text.length * 2 : text.length;
}

const isFrame = (line: string) => /^[┌├└│]/.test(line);

const LANGS: TicketLang[] = ['en', 'ru', 'tm'];

const kitchenItems = [
  {
    name: 'Шашлык из баранины с луком и зеленью',
    quantity: 3,
    details: ['+ соус', 'без перца'],
    note: 'быстрее пожалуйста',
    context: 'Комбо - Горячее',
  },
  { name: 'Lahmajun', quantity: 1, details: [] },
];

const ticket = (lang: TicketLang, paperWidth?: number) =>
  buildTicket({
    stationName: 'Mangal',
    orderNumber: 42,
    lang,
    tableLabel: 'Stol 4',
    orderType: 'DINE_IN',
    items: kitchenItems,
    orderNote: 'Аллергия на орехи, всё отдельно',
    paperWidth,
  });

const receiptParams = (lang: TicketLang, paperWidth?: number) => ({
  branchName: 'Lounge Bar',
  orderNumber: 108,
  lang,
  tableLabel: 'Stol 4',
  waiterName: 'Jemal',
  cashierName: 'Selbi',
  items: [
    {
      name: 'Plov uzbekski s baraninoi i morkovyu',
      quantity: 2,
      unitPrice: '86.00',
      totalPrice: '172.00',
      details: ['Sogansyz'],
      discounts: [{ label: 'Happy hour', amount: '17.20' }],
    },
    { name: 'Чай зелёный', quantity: 1, unitPrice: '24.00', totalPrice: '24.00', details: [] },
    { name: 'Gowurdak öý usuly', quantity: 12, unitPrice: '1250.00', totalPrice: '15000.00', details: [] },
  ],
  deliveryAddress: 'Ashgabat, Magtymguly 12, kv 5, podyezd 2',
  customerPhone: '+99365000000',
  deliveryFee: '10.00',
  subtotal: '15196.00',
  discountTotal: '17.20',
  serviceCharge: '1519.60',
  serviceChargePercent: 10,
  total: '16725.40',
  currency: 'TMT',
  qrUrl: 'https://zakazet.com/claim/abc',
  design: {
    slogan: 'Her ertir taze nahar we gowy kofe',
    address: 'Magtymguly 12',
    footer: 'Sag boluň, ýene geliň! Biz sizi garaşýarys',
  },
  paperWidth,
});

describe('paper width', () => {
  it('gives 32 columns to the narrow roll and 48 to everything else', () => {
    expect(rollColumns(58)).toBe(NARROW_ROLL_WIDTH);
    expect(NARROW_ROLL_WIDTH).toBe(32);
    // Every printer set up before the choice existed, and any value some
    // newer code might write, prints the way printers always printed.
    for (const other of [80, undefined, null, 76, 0]) {
      expect(rollColumns(other)).toBe(ROLL_WIDTH);
    }
  });

  it('prints 80 mm exactly as a printer with no width set', () => {
    for (const lang of LANGS) {
      expect(ticket(lang, 80)).toBe(ticket(lang));
      expect(buildReceipt(receiptParams(lang, 80))).toBe(buildReceipt(receiptParams(lang)));
      const cancel = { stationName: 'Bar', orderNumber: 1, itemName: 'Cay', quantity: 1, reason: 'no', lang };
      expect(buildCancelTicket({ ...cancel, paperWidth: 80 })).toBe(buildCancelTicket(cancel));
    }
  });
});

describe('the kitchen ticket on 58 mm', () => {
  it.each(LANGS)('fits the roll, rule to rule (%s)', (lang) => {
    const raw = ticket(lang, 58).split('\n');
    for (const line of raw) expect(paperWidthOf(line)).toBeLessThanOrEqual(32);
    const rules = raw.map(strip).filter((l) => /^=+$/.test(l));
    expect(rules.length).toBeGreaterThan(0);
    for (const line of rules) expect(line).toHaveLength(32);
  });

  it('wraps a long dish name rather than cutting it', () => {
    const text = ticket('ru', 58).split('\n').map(strip).join(' ');
    for (const w of ['Шашлык', 'баранины', 'луком', 'зеленью', 'быстрее', 'пожалуйста', 'отдельно']) {
      expect(text).toContain(w);
    }
  });

  it('is narrower than the 80 mm ticket, line for line', () => {
    const wide = ticket('en').split('\n').map(strip).filter((l) => /^=+$/.test(l));
    expect(wide.length).toBeGreaterThan(0);
    expect(wide.every((l) => l.length === 48)).toBe(true);
  });
});

describe('the bill on 58 mm', () => {
  it.each(LANGS)('fits the roll and closes its frame (%s)', (lang) => {
    const raw = buildReceipt(receiptParams(lang, 58)).split('\n');
    for (const line of raw) expect(paperWidthOf(line)).toBeLessThanOrEqual(32);
    const frame = raw.map(strip).filter(isFrame);
    expect(frame.length).toBeGreaterThan(10);
    for (const line of frame) expect(line).toHaveLength(32);
  });

  it('keeps every figure whole', () => {
    const text = visible(58);
    for (const figure of ['172.00', '24.00', '15000.00', '15196.00', '-17.20', '1519.60', '16725.40 TMT']) {
      expect(text).toContain(figure);
    }
  });

  it('prints the unit price under a line of more than one, and only there', () => {
    const text = visible(58);
    expect(text).toContain('2 * 86.00');
    expect(text).not.toContain('1 * 24.00');
  });

  it('has three columns where 80 mm has four', () => {
    const row = (paper?: number) =>
      buildReceipt(receiptParams('en', paper)).split('\n').map(strip).find((l) => l.includes('Item'))!;
    expect(row(58).split('│')).toHaveLength(5);
    expect(row(80).split('│')).toHaveLength(6);
  });

  it('gives a total too long for its cell a row of its own', () => {
    const raw = buildReceipt({ ...receiptParams('en', 58), total: '1234567890.00' })
      .split('\n')
      .map(strip);
    expect(raw.some((l) => l.includes('1234567890.00 TMT'))).toBe(true);
    for (const line of raw.filter(isFrame)) expect(line).toHaveLength(32);
  });

  it('feeds the preview the same 32-column lines', () => {
    const bill = composeReceipt(receiptParams('ru', 58));
    const lines = renderPreview(bill.ticket, bill.elements);
    for (const line of lines.filter((l) => /^[┌├└│]/.test(l.text))) {
      expect(line.text).toHaveLength(32);
    }
  });

  function visible(paper: number) {
    return buildReceipt(receiptParams('en', paper)).split('\n').map(strip).join('\n');
  }
});

describe('the notices on 58 mm', () => {
  it.each(LANGS)('cancel, amend and move fit the roll (%s)', (lang) => {
    const tickets = [
      buildCancelTicket({
        stationName: 'Mangal',
        orderNumber: 42,
        tableLabel: 'Stol 4',
        itemName: 'Шашлык из баранины с луком и зеленью',
        quantity: 2,
        reason: 'Гость передумал и ушёл, очень длинная причина отмены',
        note: 'без лука',
        lang,
        paperWidth: 58,
      }),
      buildAmendTicket({
        stationName: 'Mangal',
        orderNumber: 42,
        tableLabel: 'Stol 4',
        itemName: 'Шашлык из баранины с луком и зеленью',
        wasQuantity: 1,
        nowQuantity: 3,
        details: ['+ соус острый с чесноком и зеленью'],
        lang,
        paperWidth: 58,
      }),
      buildMoveTicket({
        stationName: 'Mangal',
        orderNumber: 42,
        fromLabel: 'Stol 4',
        toLabel: 'VIP 2',
        lang,
        paperWidth: 58,
      }),
    ];
    for (const t of tickets) {
      for (const line of t.split('\n')) {
        // A double-height callout keeps its columns; only width doubles.
        expect(paperWidthOf(line)).toBeLessThanOrEqual(32);
      }
      expect(t.split('\n').map(strip)).toContain('='.repeat(32));
    }
  });
});

describe('the test page', () => {
  it.each([
    [58, 32],
    [80, 48],
  ])('rules exactly the paper it is set to (%i mm)', (paper, cols) => {
    const lines = buildTestPage({ printerName: 'Pizza 1.31', lang: 'ru', paperWidth: paper })
      .split('\n')
      .map(strip);
    expect(lines).toContain('1234567890'.repeat(5).slice(0, cols));
    expect(lines.join('\n')).toContain(`${paper} мм - ${cols} знаков`);
    for (const line of lines.filter(isFrame)) expect(line).toHaveLength(cols);
    for (const line of lines) expect(line.length).toBeLessThanOrEqual(cols);
  });
});

describe('the logo on 58 mm', () => {
  it('is rastered to the 384 dots of the narrow head', () => {
    const png = new PNG({ width: 600, height: 10 });
    png.data.fill(0);
    for (let i = 3; i < png.data.length; i += 4) png.data[i] = 255;
    const buffer = PNG.sync.write(png);

    expect(rollDots(58)).toBe(384);
    expect(rollDots(80)).toBe(576);
    expect(rollDots(null)).toBe(576);

    const narrow = rasterize(buffer, rollDots(58));
    expect(narrow.width).toBe(384);
    // GS v 0 m xL xH: the row is 48 bytes, the head's whole width.
    expect(narrow.command[4] + (narrow.command[5] << 8)).toBe(48);
    const wide = rasterize(buffer, rollDots(80));
    expect(wide.command[4] + (wide.command[5] << 8)).toBe(72);
  });
});

describe('the courier slip', () => {
  const slip = (lang: TicketLang, paperWidth?: number, paid = false) =>
    buildCourierTicket({
      orderNumber: 2318,
      lang,
      customerName: 'Maral',
      customerPhone: '+99365111222',
      deliveryAddress: 'Мкр. Парахат 7, дом 12, подъезд 3, этаж 5, кв. 44',
      orderNote: 'позвонить за 5 минут',
      items: [{ name: 'Плов', quantity: 2, details: ['+ салат'] }],
      total: '250.00',
      deliveryFee: '20.00',
      toRestaurant: paid ? null : '230.00',
      currency: 'TMT',
      paid,
      paymentMethod: 'CASH',
      paperWidth,
    });

  it.each([80, 58])('fits a %i mm roll, the large address included', (width) => {
    for (const lang of LANGS) {
      for (const line of slip(lang, width).split('\n')) {
        expect(paperWidthOf(line)).toBeLessThanOrEqual(width === 58 ? 32 : 48);
      }
    }
  });

  it('prints the date and time large', () => {
    const line = slip('ru', 58).split('\n').find((l) => /\d{2}\.\d{2}\.\d{4} \d{2}:\d{2}/.test(l));
    expect(line).toBeDefined();
    expect(line).toContain('\x1d!\x11');
  });

  it('keeps every word of the address', () => {
    const text = slip('ru', 58).split('\n').map(strip).join(' ');
    for (const w of ['Парахат', 'подъезд', 'кв.', '44']) expect(text).toContain(w);
  });

  it('carries the short number, what to collect, and how', () => {
    const text = slip('ru').split('\n').map(strip);
    expect(text[0]).toBe('КУРЬЕР #18');
    expect(text).toContain('ВЗЯТЬ С КЛИЕНТА (наличными)');
    expect(text).toContain('250.00 TMT');
  });

  it('shows the delivery price, and what to give the restaurant under the sum, smaller', () => {
    const raw = slip('ru').split('\n');
    const text = raw.map(strip);
    expect(text).toContain('Доставка: 20.00 TMT');
    const sum = text.indexOf('250.00 TMT');
    expect(text[sum + 1]).toBe('ДАТЬ РЕСТОРАНУ');
    expect(text[sum + 2]).toBe('230.00 TMT');
    // The guest's sum is double width; the restaurant's only double height.
    expect(raw[sum]).toContain('\x1d!\x11');
    expect(raw[sum + 2]).toContain('\x1d!\x01');
    expect(text.join(' ')).not.toMatch(/\dx /);
  });

  it('says it is paid instead of asking for money', () => {
    const text = slip('ru', 80, true).split('\n').map(strip);
    expect(text).toContain('ОПЛАЧЕНО');
    expect(text.join(' ')).not.toContain('ВЗЯТЬ');
  });
});

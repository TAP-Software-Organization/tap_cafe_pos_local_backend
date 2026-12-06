import {
  buildAmendTicket,
  buildCancelTicket,
  buildMoveTicket,
  buildReceipt,
  buildTestPage,
  buildTicket,
  encodeTicket,
  printerModelOf,
  type TicketLang,
} from './escpos-printer';

/// Zywell ZY908, as measured at Lounge Bar: ESC t 2 is a Latin page holding
/// the PC852 Turkmen letters and the single rules, ESC t 37 is PC866 (Russian
/// + rules), and ESC @ drops the line so far and the formatting and goes back
/// to the page the printer is set to start on. That page differs per printer:
/// PC866 on the till (firmware 2022), PC437 in the kitchen (firmware 2025,
/// 5 Dec 2026) — so this one starts on PC437, the case that has to work.

const CP866_UPPER = 'АБВГДЕЖЗИЙКЛМНОПРСТУФХЦЧШЩЪЫЬЭЮЯ';
const CP866_LOWER_A = 'абвгдежзийклмноп';
const CP866_LOWER_B = 'рстуфхцчшщъыьэюя';
const BOX: Record<number, string> = {
  0xc4: '─', 0xb3: '│', 0xda: '┌', 0xc2: '┬', 0xbf: '┐',
  0xc3: '├', 0xc5: '┼', 0xb4: '┤', 0xc0: '└', 0xc1: '┴', 0xd9: '┘',
};
const LATIN: Record<number, string> = {
  0x84: 'ä', 0x8e: 'Ä', 0xe5: 'ň', 0xd5: 'Ň', 0x94: 'ö', 0x99: 'Ö',
  0xad: 'ş', 0xb8: 'Ş', 0x81: 'ü', 0x9a: 'Ü', 0xec: 'ý', 0xed: 'Ý',
  0xa7: 'ž', 0xa6: 'Ž', 0x87: 'ç', 0x80: 'Ç',
};

function cyrillicOf(b: number): string | undefined {
  if (BOX[b]) return BOX[b];
  if (b >= 0x80 && b <= 0x9f) return CP866_UPPER[b - 0x80];
  if (b >= 0xa0 && b <= 0xaf) return CP866_LOWER_A[b - 0xa0];
  if (b >= 0xe0 && b <= 0xef) return CP866_LOWER_B[b - 0xe0];
  if (b === 0xf0) return 'Ё';
  if (b === 0xf1) return 'ё';
  return undefined;
}

interface PrintedLine {
  text: string;
  bold: number;
  size: number;
  align: number;
}

/// A make-believe Zywell. Reads the bytes the way the real one does and
/// fails the test on anything the real one would get wrong.
function zywell(bytes: Buffer): PrintedLine[] {
  const lines: PrintedLine[] = [];
  let page: 'cyr' | 'latin' | 'pc437' = 'pc437';
  let text = '';
  let state = { bold: 0, size: 0, align: 0 };
  let lineState = { ...state };
  let i = 0;
  while (i < bytes.length) {
    const b = bytes[i];
    if (b === 0x1b) {
      const c = bytes[i + 1];
      if (c === 0x40) {
        if (text.length) throw new Error(`ESC @ in the middle of "${text}" would drop it`);
        page = 'pc437';
        state = { bold: 0, size: 0, align: 0 };
        lineState = { ...state };
        i += 2;
        continue;
      }
      if (c === 0x32 || c === 0x6d) { i += 2; continue; }
      const n = bytes[i + 2];
      if (c === 0x74) {
        if (n === 2) page = 'latin';
        else if (n === 37) page = 'cyr';
        else throw new Error(`ESC t ${n}: not a page this Zywell has for us`);
      }
      if (c === 0x45) state.bold = n;
      if (c === 0x61) state.align = n;
      if (text.length === 0) lineState = { ...state };
      i += 3;
      continue;
    }
    if (b === 0x1c) { i += 2; continue; }
    if (b === 0x1d && bytes[i + 1] === 0x21) {
      state.size = bytes[i + 2];
      if (text.length === 0) lineState = { ...state };
      i += 3;
      continue;
    }
    if (b === 0x1d && bytes[i + 1] === 0x28) {
      const len = bytes[i + 3] + bytes[i + 4] * 256;
      i += 5 + len;
      continue;
    }
    if (b === 0x0a) {
      lines.push({ text, ...lineState });
      text = '';
      lineState = { ...state };
      i += 1;
      continue;
    }
    if (b < 0x80) {
      text += String.fromCharCode(b);
    } else {
      const glyph =
        page === 'cyr' ? cyrillicOf(b) : page === 'latin' ? (LATIN[b] ?? BOX[b]) : undefined;
      text += glyph ?? '�';
    }
    i += 1;
  }
  if (text.length) lines.push({ text, ...lineState });
  return lines;
}

const plainText = (ticket: string) =>
  ticket
    .replace(/\x1d\(k([\s\S])([\s\S])/g, (_m, lo: string, hi: string) => `\x1d(k${lo}${hi}`)
    .split('\n');

const LANGS: TicketLang[] = ['en', 'ru', 'tm'];

const kitchenItems = [
  { name: 'Шашлык из баранины', quantity: 3, details: ['+ соус', 'без перца'], note: 'быстрее' },
  { name: 'Gyzgyn naharlar: ýaňy bişen çörek', quantity: 1, details: [] },
];

const ticket = (lang: TicketLang, paperWidth?: number) =>
  buildTicket({
    stationName: 'Mangal',
    orderNumber: 42,
    lang,
    tableLabel: 'Stol 4',
    orderType: 'DINE_IN',
    items: kitchenItems,
    orderNote: 'Аллергия на орехи',
    paperWidth,
  });

const receipt = (lang: TicketLang, paperWidth?: number) =>
  buildReceipt({
    branchName: 'Lounge Bar',
    orderNumber: 108,
    lang,
    tableLabel: 'Stol 4',
    items: [
      { name: 'Чай зелёный', quantity: 1, unitPrice: '24.00', totalPrice: '24.00', details: [] },
      { name: 'Gowurdak öý usuly', quantity: 2, unitPrice: '50.00', totalPrice: '100.00', details: [] },
    ],
    subtotal: '124.00',
    discountTotal: '0.00',
    serviceCharge: '0.00',
    serviceChargePercent: 0,
    total: '124.00',
    currency: 'm.',
    qrUrl: 'https://zakazet.com/claim/' + 'x'.repeat(40),
    design: { footer: 'Sag boluň, ýene geliň!' },
    paperWidth,
  });

describe('printer model', () => {
  it('treats anything but zywell as an Xprinter', () => {
    expect(printerModelOf('zywell')).toBe('zywell');
    for (const other of ['xprinter', undefined, null, '', 'epson', 'ZYWELL']) {
      expect(printerModelOf(other)).toBe('xprinter');
    }
  });

  it('leaves the Xprinter bytes exactly as they were', () => {
    for (const lang of LANGS) {
      for (const t of [ticket(lang), receipt(lang), ticket(lang, 58)]) {
        expect(encodeTicket(t, 'xprinter').equals(encodeTicket(t))).toBe(true);
        expect(encodeTicket(t, 'something-new').equals(encodeTicket(t))).toBe(true);
      }
    }
  });
});

describe('encoding for a Zywell', () => {
  it('never sends a page number meant for an Xprinter', () => {
    for (const lang of LANGS) {
      for (const width of [80, 58]) {
        const bytes = encodeTicket(ticket(lang, width), 'zywell');
        for (let i = 0; i < bytes.length - 2; i++) {
          if (bytes[i] === 0x1b && bytes[i + 1] === 0x74) expect([2, 37]).toContain(bytes[i + 2]);
        }
      }
    }
  });

  it('prints Russian, Turkmen and the rules right on every ticket', () => {
    const tickets = (lang: TicketLang, w: number) => [
      ticket(lang, w),
      receipt(lang, w),
      buildTestPage({ printerName: 'Zywell', lang, paperWidth: w }),
      buildCancelTicket({
        stationName: 'Mangal', orderNumber: 7, tableLabel: 'Stol 4', itemName: 'Çorba / Суп',
        quantity: 2, reason: 'Гость передумал', note: 'sogansyz', lang, paperWidth: w,
      }),
      buildAmendTicket({
        stationName: 'Mangal', orderNumber: 7, tableLabel: 'Stol 4', itemName: 'Шашлык',
        wasQuantity: 1, nowQuantity: 3, details: ['+ ýakymly sous'], lang, paperWidth: w,
      }),
      buildMoveTicket({ stationName: 'Mangal', orderNumber: 7, fromLabel: 'Stol 4', toLabel: 'Içerki zal 2', lang, paperWidth: w }),
    ];
    for (const lang of LANGS) {
      for (const w of [80, 58]) {
        for (const t of tickets(lang, w)) {
          const printed = zywell(encodeTicket(t, 'zywell'));
          const all = printed.map((l) => l.text).join('\n');
          expect(all).not.toContain('�');
          expect(all).not.toContain('?');
        }
      }
    }
  });

  it('keeps the Turkmen letters on a line without Russian', () => {
    const printed = zywell(encodeTicket(receipt('tm'), 'zywell')).map((l) => l.text);
    expect(printed.some((l) => l.includes('Gowurdak öý usuly'))).toBe(true);
    expect(printed.some((l) => l.includes('Sag boluň, ýene geliň!'))).toBe(true);
    // The rules of a framed row with a Turkmen name in it stay rules.
    expect(printed.some((l) => l.startsWith('│') && l.includes('öý'))).toBe(true);
  });

  it('drops the marks of Turkmen letters on a line that has Russian in it', () => {
    const t = `\x1b@\x1c.\x1bt\x11Чай ýaşyl\n`;
    expect(zywell(encodeTicket(t, 'zywell')).map((l) => l.text)).toEqual(['Чай yasyl']);
  });

  it('comes back to Cyrillic with a reset and puts the formatting back', () => {
    const t =
      `\x1b@\x1c.\x1bt\x11` +
      `\x1ba1\x1bE1\x1d!\x11Çörek\n` + // Turkmen, centred, bold, big
      `Хлеб\n` + // Russian: needs PC866 again, same styling
      `\x1bE0\x1d!\x00\x1ba0\x1b3\x18├──┤\n` + // rules only: stays where it is
      `ýok\n` +
      `да\n`;
    const bytes = encodeTicket(t, 'zywell');
    const printed = zywell(bytes);
    expect(printed.map((l) => l.text)).toEqual(['Çörek', 'Хлеб', '├──┤', 'ýok', 'да']);
    expect(printed[1]).toMatchObject({ bold: 0x31, size: 0x11, align: 0x31 });
    expect(printed[4]).toMatchObject({ bold: 0x30, size: 0, align: 0x30 });
    // The line spacing set for the table is set again after the reset.
    const afterLastReset = bytes.subarray(bytes.lastIndexOf(Buffer.from([0x1b, 0x40])));
    expect(afterLastReset.includes(Buffer.from([0x1b, 0x33, 0x18]))).toBe(true);
  });

  it('does not switch pages for a ticket that is all Russian', () => {
    // Swapped in the items, not in the printed text: the wide dish lines wrap,
    // and the phrase can be split across two of them.
    const allRussian = buildTicket({
      stationName: 'Mangal', orderNumber: 42, lang: 'ru', tableLabel: 'Стол 4', orderType: 'DINE_IN',
      items: JSON.parse(JSON.stringify(kitchenItems).split('ýaňy bişen çörek').join('свежий хлеб')),
      orderNote: 'Аллергия на орехи',
    });
    const bytes = encodeTicket(allRussian, 'zywell');
    const resets = bytes.filter((_b, i) => bytes[i] === 0x1b && bytes[i + 1] === 0x40).length;
    expect(resets).toBe(1);
    // Only the Cyrillic page, once, right after the reset.
    expect(bytes.includes(Buffer.from([0x1b, 0x74, 0x02]))).toBe(false);
    expect(bytes.subarray(0, 5)).toEqual(Buffer.from([0x1b, 0x40, 0x1b, 0x74, 37]));
  });

  it('copies a QR command whole, length bytes and all', () => {
    // A 40+ character URL makes the length byte larger than a newline.
    const t = receipt('ru');
    const bytes = encodeTicket(t, 'zywell');
    const url = Buffer.from('https://zakazet.com/claim/' + 'x'.repeat(40));
    expect(bytes.includes(url)).toBe(true);
    expect(plainText(t).length).toBeGreaterThan(0);
  });
});

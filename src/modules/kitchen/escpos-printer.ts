import { Socket } from 'net';
import { Logger } from '@nestjs/common';

/// Columns on the roll at normal font. An 80mm printer gives 48, a 58mm one
/// 32; the builders lay every line out against this, so a different roll is a
/// one-line change.
export const ROLL_WIDTH = 48;

const ESC = '\x1b';
const GS = '\x1d';
const FS = '\x1c';

const INIT = `${ESC}@`;
/// Cancel the double-byte Chinese mode these printers ship in. Left on, the
/// printer reads two high bytes as one GBK glyph, so a Cyrillic name comes out
/// as Chinese — which is exactly what it did before this line existed.
const CANCEL_CHINESE = `${FS}.`;
/// Code page 17 = PC866, the one that carries Cyrillic. Set once at the top of
/// every ticket so the bytes written below are read the way they were encoded.
const CODEPAGE_866 = `${ESC}t\x11`;

const BOLD_ON = `${ESC}E1`;
const BOLD_OFF = `${ESC}E0`;

const ALIGN_LEFT = `${ESC}a0`;
const ALIGN_CENTER = `${ESC}a1`;

/// `GS ! n` — the low nibble is height, the high nibble width, so 0x11 is
/// double both ways and 0x01 is double height on the same number of columns.
const SIZE_NORMAL = `${GS}!\x00`;
const SIZE_TALL = `${GS}!\x01`;
const SIZE_BIG = `${GS}!\x11`;

/// The cutter sits a few lines downstream of the print head, so the paper has
/// to advance past it before the blade comes down or the cut takes the last
/// line. Feeding a little further than that leaves the ticket a bottom margin
/// to match the top one.
const FEED_AND_CUT = `${ESC}d\x08${ESC}m`;

const logger = new Logger('EscPosPrinter');

// ---------------------------------------------------------------------------
// Text
// ---------------------------------------------------------------------------

/// Characters a thermal printer has no glyph for, mapped to ones it does.
/// A typographic dash written straight to the roll comes out as garbage —
/// the printer reads bytes in a single-byte code page, not UTF-8.
const TRANSLITERATIONS: Record<string, string> = {
  '—': '-', '–': '-', '−': '-',
  '‘': "'", '’': "'", '‚': ',',
  '“': '"', '”': '"', '„': '"',
  '…': '...', ' ': ' ', '•': '*', '·': '-',
  // Turkmen and Turkish letters PC866 does not carry.
  'ä': 'a', 'Ä': 'A', 'ň': 'n', 'Ň': 'N', 'ö': 'o', 'Ö': 'O',
  'ş': 's', 'Ş': 'S', 'ü': 'u', 'Ü': 'U', 'ý': 'y', 'Ý': 'Y',
  'ž': 'z', 'Ž': 'Z', 'ç': 'c', 'Ç': 'C', 'ı': 'i', 'İ': 'I',
  'ğ': 'g', 'Ğ': 'G',
};

/// Customer/staff free-text (item + order notes, names) is attacker-influenced
/// — notably from the unauthenticated table tablet. Strip every control byte
/// so it can't smuggle raw ESC/POS commands (cut, open cash drawer, feed the
/// whole roll) into a ticket. Printable chars and spaces only; the builder
/// adds its own line breaks.
export function sanitize(text: string): string {
  let out = '';
  for (const char of text) {
    out += TRANSLITERATIONS[char] ?? char;
  }
  // eslint-disable-next-line no-control-regex
  return out.replace(/[\x00-\x1f\x7f]/g, ' ').trimEnd();
}

/// PC866 high range for the Russian alphabet. Everything else in a ticket is
/// ASCII, which the code page shares with UTF-8 byte for byte.
function cp866Byte(codePoint: number): number | null {
  if (codePoint >= 0x410 && codePoint <= 0x42f) return codePoint - 0x410 + 0x80; // А..Я
  if (codePoint >= 0x430 && codePoint <= 0x43f) return codePoint - 0x430 + 0xa0; // а..п
  if (codePoint >= 0x440 && codePoint <= 0x44f) return codePoint - 0x440 + 0xe0; // р..я
  if (codePoint === 0x401) return 0xf0; // Ё
  if (codePoint === 0x451) return 0xf1; // ё
  return null;
}

/// Turns a built ticket into the bytes the printer expects. Anything with no
/// glyph becomes '?' rather than a multi-byte sequence the printer would read
/// as two pieces of nonsense.
export function encodeTicket(ticket: string): Buffer {
  const bytes: number[] = [];
  for (const char of ticket) {
    const code = char.codePointAt(0)!;
    if (code < 0x80) {
      bytes.push(code);
      continue;
    }
    const mapped = cp866Byte(code);
    bytes.push(mapped ?? 0x3f);
  }
  return Buffer.from(bytes);
}

/// Splits a long line across the roll on word boundaries.
function wrap(text: string, width: number = ROLL_WIDTH): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  const out: string[] = [];
  let line = '';
  for (const word of words) {
    if (line.length === 0) {
      line = word;
    } else if (line.length + 1 + word.length <= width) {
      line += ' ' + word;
    } else {
      out.push(line);
      line = word;
    }
    // A single word longer than the roll still has to go somewhere.
    while (line.length > width) {
      out.push(line.slice(0, width));
      line = line.slice(width);
    }
  }
  if (line.length > 0) out.push(line);
  return out;
}

/// A label on the left and an amount hard against the right margin.
///
/// When the two cannot share a line the label wraps and the amount takes the
/// line below on its own — a price pushed off the edge, or silently truncated,
/// is worse than one on its own line.
function moneyRow(left: string, right: string): string[] {
  const label = sanitize(left);
  if (label.length + 1 + right.length <= ROLL_WIDTH) {
    return [label + ' '.repeat(ROLL_WIDTH - label.length - right.length) + right];
  }
  const lines = wrap(label, ROLL_WIDTH - right.length - 1);
  const last = lines.pop() ?? '';
  if (last.length + 1 + right.length <= ROLL_WIDTH) {
    lines.push(last + ' '.repeat(ROLL_WIDTH - last.length - right.length) + right);
  } else {
    lines.push(last, right.padStart(ROLL_WIDTH));
  }
  return lines;
}

const rule = (char = '-') => char.repeat(ROLL_WIDTH);

const centered = (text: string) => {
  const clean = sanitize(text);
  if (clean.length >= ROLL_WIDTH) return clean;
  return ' '.repeat(Math.floor((ROLL_WIDTH - clean.length) / 2)) + clean;
};

/// Day and time in one short, unambiguous piece. `toLocaleString` follows the
/// server's locale, which puts an American date on a Turkmen counter.
function stamp(at: Date = new Date()): string {
  const pad = (n: number) => `${n}`.padStart(2, '0');
  return (
    `${pad(at.getDate())}.${pad(at.getMonth() + 1)}.${at.getFullYear()} ` +
    `${pad(at.getHours())}:${pad(at.getMinutes())}`
  );
}

/// `Order #12` and the table it belongs to, as one line the eye can scan.
const orderLine = (orderNumber: number, tableLabel?: string) =>
  `Order #${orderNumber}${tableLabel ? '  ' + sanitize(tableLabel) : ''}`;

/// Setup bytes belong on the same line as the text they style. Emitting them
/// as their own entry costs a blank line of paper each — three of them stacked
/// above the branch name before this was written this way.
const START = INIT + CANCEL_CHINESE + CODEPAGE_866;

function header(title: string, orderNumber: number, tableLabel?: string): string[] {
  return [
    START + ALIGN_CENTER + SIZE_BIG + BOLD_ON + sanitize(title).toUpperCase() + BOLD_OFF + SIZE_NORMAL,
    SIZE_TALL + orderLine(orderNumber, tableLabel) + SIZE_NORMAL,
    stamp(),
    ALIGN_LEFT + rule('='),
  ];
}

const footer = (closing?: string): string[] => [
  rule('='),
  ...(closing ? [ALIGN_CENTER + closing + ALIGN_LEFT] : []),
  FEED_AND_CUT,
];

// ---------------------------------------------------------------------------
// Tickets
// ---------------------------------------------------------------------------

/// One line of an order as the kitchen reads it: the quantity and name big
/// enough to catch at a glance, its options and note indented under it.
function kitchenLines(item: {
  name: string;
  quantity: number;
  note?: string | null;
  details: string[];
}): string[] {
  const lines: string[] = [];
  const title = `${item.quantity}x ${sanitize(item.name)}`;
  // Double-width halves the columns, so the name wraps against that.
  for (const chunk of wrap(title, Math.floor(ROLL_WIDTH / 2))) {
    lines.push(SIZE_BIG + chunk + SIZE_NORMAL);
  }
  for (const detail of item.details) {
    for (const chunk of wrap(`- ${sanitize(detail)}`, ROLL_WIDTH - 3)) {
      lines.push('   ' + chunk);
    }
  }
  if (item.note) {
    for (const chunk of wrap(`! ${sanitize(item.note)}`, ROLL_WIDTH - 3)) {
      lines.push(BOLD_ON + '   ' + chunk + BOLD_OFF);
    }
  }
  return lines;
}

export function buildTicket(params: {
  stationName: string;
  orderNumber: number;
  tableLabel?: string;
  items: { name: string; quantity: number; note?: string | null; details: string[] }[];
}): string {
  const lines = header(params.stationName, params.orderNumber, params.tableLabel);
  params.items.forEach((item, index) => {
    if (index > 0) lines.push(rule());
    lines.push(...kitchenLines(item));
  });
  lines.push(...footer());
  return lines.join('\n');
}

/// Tells a station to stop making something. Deliberately loud and short: a
/// cook glancing at the rail has to tell it apart from an order ticket at
/// once, or they will keep cooking.
export function buildCancelTicket(params: {
  stationName: string;
  orderNumber: number;
  tableLabel?: string;
  itemName: string;
  quantity: number;
  reason: string;
  note?: string | null;
}): string {
  const lines = [
    START + ALIGN_CENTER + SIZE_BIG + BOLD_ON + '** CANCEL **' + BOLD_OFF + SIZE_NORMAL,
    SIZE_TALL + sanitize(params.stationName).toUpperCase() + SIZE_NORMAL,
    orderLine(params.orderNumber, params.tableLabel),
    stamp(),
    ALIGN_LEFT + rule('='),
    ...kitchenLines({
      name: params.itemName,
      quantity: params.quantity,
      note: params.note,
      details: [],
    }),
    rule(),
    ...wrap(`Reason: ${sanitize(params.reason)}`),
    rule('='),
    ALIGN_CENTER + SIZE_TALL + BOLD_ON + 'DO NOT MAKE' + BOLD_OFF + SIZE_NORMAL + ALIGN_LEFT,
    FEED_AND_CUT,
  ];
  return lines.join('\n');
}

/// Tells a station that a line it already has has changed. Prints the line as
/// it stands now, not a diff: a cook comparing two pieces of paper is how the
/// wrong thing gets made.
export function buildAmendTicket(params: {
  stationName: string;
  orderNumber: number;
  tableLabel?: string;
  itemName: string;
  wasQuantity: number;
  nowQuantity: number;
  details: string[];
  note?: string | null;
}): string {
  const lines = [
    START + ALIGN_CENTER + SIZE_BIG + BOLD_ON + '** CHANGED **' + BOLD_OFF + SIZE_NORMAL,
    SIZE_TALL + sanitize(params.stationName).toUpperCase() + SIZE_NORMAL,
    orderLine(params.orderNumber, params.tableLabel),
    stamp(),
    ALIGN_LEFT + rule('='),
    'NOW MAKE:',
    ...kitchenLines({
      name: params.itemName,
      quantity: params.nowQuantity,
      note: params.note,
      details: params.details,
    }),
  ];
  if (params.wasQuantity !== params.nowQuantity) {
    lines.push(rule(), `(was ${params.wasQuantity}x)`);
  }
  lines.push(
    rule('='),
    ALIGN_CENTER + 'REPLACES THE EARLIER TICKET' + ALIGN_LEFT,
    FEED_AND_CUT,
  );
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Receipt
// ---------------------------------------------------------------------------

/// The guest's bill. Unlike a kitchen ticket this is a document a person
/// checks against what they ate, so it carries prices, any discount that was
/// applied, and a total that stands out from the lines above it.
export function buildReceipt(params: {
  branchName: string;
  orderNumber: number;
  tableLabel?: string;
  items: {
    name: string;
    quantity: number;
    unitPrice: string;
    totalPrice: string;
    details: string[];
  }[];
  /// Set on a delivery order; printed under the header so the courier has it.
  deliveryAddress?: string | null;
  deliveryFee?: string;
  subtotal: string;
  discountTotal: string;
  serviceCharge: string;
  serviceChargePercent: number;
  total: string;
  currency: string;
}): string {
  const lines = header(params.branchName, params.orderNumber, params.tableLabel);

  if (params.deliveryAddress) {
    lines.push(BOLD_ON + 'DELIVERY' + BOLD_OFF);
    // Wrapped to the roll rather than truncated — half an address is worse
    // than no address.
    lines.push(...wrap(sanitize(params.deliveryAddress)));
    lines.push(rule());
  }

  for (const item of params.items) {
    lines.push(...moneyRow(`${item.quantity}x ${item.name}`, item.totalPrice));
    // The unit price only says something when there is more than one.
    if (item.quantity > 1) lines.push(`   @ ${item.unitPrice}`);
    for (const detail of item.details) {
      for (const chunk of wrap(`- ${sanitize(detail)}`, ROLL_WIDTH - 3)) {
        lines.push('   ' + chunk);
      }
    }
  }

  lines.push(rule());
  lines.push(...moneyRow('Subtotal', params.subtotal));
  if (Number(params.discountTotal) > 0) {
    lines.push(...moneyRow('Discount', `-${params.discountTotal}`));
  }
  // Charged on top of what was ordered, so it is named and shown as its own
  // line — a guest should never have to work out why the total is bigger than
  // the food.
  if (Number(params.serviceCharge) > 0) {
    lines.push(...moneyRow(`Service ${params.serviceChargePercent}%`, params.serviceCharge));
  }
  if (Number(params.deliveryFee ?? 0) > 0) {
    lines.push(...moneyRow('Delivery', params.deliveryFee!));
  }

  lines.push(rule('='));
  lines.push(
    SIZE_TALL +
      BOLD_ON +
      moneyRow('TOTAL', `${params.total} ${params.currency}`).join('\n') +
      BOLD_OFF +
      SIZE_NORMAL,
  );
  lines.push(rule('='), ALIGN_CENTER + 'Thank you!' + ALIGN_LEFT, FEED_AND_CUT);
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Transport
// ---------------------------------------------------------------------------

/// Best-effort raw TCP send — a printer being offline should never block
/// the kitchen from cooking. Callers log/inspect the result but never throw.
export function sendTicket(
  ip: string,
  port: number,
  ticket: string,
  timeoutMs = 3000,
): Promise<{ success: boolean; error?: string }> {
  return new Promise((resolve) => {
    const socket = new Socket();
    let settled = false;
    const finish = (result: { success: boolean; error?: string }) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(result);
    };

    socket.setTimeout(timeoutMs);
    socket.on('timeout', () => finish({ success: false, error: 'timeout' }));
    socket.on('error', (err) => {
      logger.warn(`Print to ${ip}:${port} failed: ${err.message}`);
      finish({ success: false, error: err.message });
    });
    socket.connect(port, ip, () => {
      socket.write(encodeTicket(ticket), (err) => {
        if (err) finish({ success: false, error: err.message });
        else finish({ success: true });
      });
    });
  });
}

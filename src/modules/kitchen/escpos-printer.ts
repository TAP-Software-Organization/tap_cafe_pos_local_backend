import { Socket } from "net";
import { Logger } from "@nestjs/common";
import { discountLines } from "../orders/bill-discounts";
import type { AppliedPromotion } from "../orders/bill-discounts";
import { publicOrderNumber } from "../../common/utils/public-order-number";

/// Columns on the roll at normal font. An 80mm printer gives 48, a 58mm one
/// 32. Each printer says which paper it takes (`paperWidth`, in mm), and the
/// builders lay every line out against the columns that paper has.
export const ROLL_WIDTH = 48;
export const NARROW_ROLL_WIDTH = 32;

/// The paper a printer takes, in mm. 80 is every printer set up before this
/// was a choice; 58 is the narrow roll (sold as 57 and 58, and the 50 mm
/// printers print the same 32 columns).
export type PaperWidth = 80 | 58;
export const PAPER_WIDTHS: readonly PaperWidth[] = [80, 58];

/// Columns at normal font for a printer's paper. Anything that is not the
/// narrow roll prints as 80 mm: an unknown value written by some newer code
/// should give the ticket every printer used to get, not a broken one.
export const rollColumns = (paperWidth?: number | null): number =>
  paperWidth === 58 ? NARROW_ROLL_WIDTH : ROLL_WIDTH;

/// Where every column of every table on the roll falls, for one paper.
///
/// 80 mm keeps the four-column bill — item, qty, price, sum — exactly as it
/// always printed. 32 columns cannot hold four readable ones: with the
/// frame's five verticals the name would get six characters. So the narrow
/// bill drops the price column, and a line of more than one prints its unit
/// price under the name (`3 * 24.00`) where a guest checking the sum finds it.
interface Layout {
  width: number;
  /// Bill table columns, borders excluded.
  cols: number[];
  /// Whether `cols` has a price column (80 mm) or not (58 mm).
  priced: boolean;
  /// The rows under the items: the label, and one wide amount.
  summaryCols: number[];
  /// Kitchen ticket: how many, and what.
  kitchenCols: number[];
  /// The two kitchen columns merged, for the order's note.
  kitchenWide: number[];
}

function layoutFor(paperWidth?: number | null): Layout {
  const width = rollColumns(paperWidth);
  // Four columns and five verticals fill 48 exactly; three and four fill 32.
  // The narrow sum is a character wider than the wide one's, so a 15000.00
  // line fits rather than losing its last digit.
  const cols = width === ROLL_WIDTH ? [21, 5, 8, 9] : [13, 5, 10];
  const figures = cols.slice(1);
  // Dish first, how many after it (Rasul, 21 Dec 2026: the count belongs on
  // the right). A cook reads down the names looking for the dish and takes
  // the number once they have found it, so the names start at the same
  // column on every line and the figures line up in their own narrow one.
  const kitchenCols = [width - 5 - 3, 5];
  return {
    width,
    cols,
    priced: cols.length === 4,
    summaryCols: [
      cols[0],
      figures.reduce((a, b) => a + b, 0) + figures.length - 1,
    ],
    kitchenCols,
    kitchenWide: [kitchenCols[0] + kitchenCols[1] + 1],
  };
}

const WIDE_LAYOUT = layoutFor(80);

const ESC = "\x1b";
const GS = "\x1d";
const FS = "\x1c";

const INIT = `${ESC}@`;
/// Cancel the double-byte Chinese mode these printers ship in. Left on, the
/// printer reads two high bytes as one GBK glyph, so a Cyrillic name comes out
/// as Chinese — which is exactly what it did before this line existed.
const CANCEL_CHINESE = `${FS}.`;
/// Code page 17 = PC866, the one that carries Cyrillic. Set once at the top of
/// every ticket so the bytes written below are read the way they were encoded.
/// Most of the bill: Cyrillic, and the box-drawing glyphs the table is
/// ruled with.
const PAGE_866 = 0x11;

/// The Turkmen letters. Which number this is depends on the printer, so it
/// was settled by printing the same six letters on every candidate page and
/// reading the paper: this one answers on 18, PC852.
const PAGE_852 = 18;

const CODEPAGE_866 = `${ESC}t${String.fromCharCode(PAGE_866)}`;

const BOLD_ON = `${ESC}E1`;
const BOLD_OFF = `${ESC}E0`;

const ALIGN_LEFT = `${ESC}a0`;
const ALIGN_CENTER = `${ESC}a1`;

/// `GS ! n` — the low nibble is height, the high nibble width, so 0x11 is
/// double both ways and 0x01 is double height on the same number of columns.
const SIZE_NORMAL = `${GS}!\x00`;
const SIZE_TALL = `${GS}!\x01`;
const SIZE_BIG = `${GS}!\x11`;

/// Line spacing in dots. The default leaves a gap between rows, which breaks
/// every vertical of a ruled table into dashes; 24 is the height of a
/// character cell, so rows touch and the box joins up. Set it only around the
/// table — a double-height line needs the room the default gives it.
const LINE_SPACING_TIGHT = `${ESC}3\x18`;
const LINE_SPACING_DEFAULT = `${ESC}2`;

/// The cutter sits a few lines downstream of the print head, so the paper has
/// to advance past it before the blade comes down or the cut takes the last
/// line. Feeding a little further than that leaves the ticket a bottom margin
/// to match the top one.
const FEED_AND_CUT = `${ESC}d\x08${ESC}m`;

/// `ESC B n t` — the printer's buzzer, n times for t × 50 ms. Every paper a
/// kitchen station gets beeps (Lounge Bar, 6 Dec 2026: their old system did,
/// and a ticket that comes out in silence waits on the rail). XPrinter and
/// Zywell both take it; a printer without a buzzer ignores it. The buzzer
/// may need switching on in the printer's own settings.
const BEEP = `${ESC}B\x03\x02`;
const KITCHEN_END = BEEP + FEED_AND_CUT;

const logger = new Logger("EscPosPrinter");

// ---------------------------------------------------------------------------
// Language
// ---------------------------------------------------------------------------

/// What a printer prints in. Each station carries its own, and the receipt
/// printer another — the bar and the counter can be staffed by different
/// people.
export type TicketLang = "en" | "ru" | "tm";

export const isTicketLang = (value: string): value is TicketLang =>
  value === "en" || value === "ru" || value === "tm";

/// The fixed words on a ticket. Item names come from the order, not from here.
const WORDS = {
  order: { en: "Order", ru: "Заказ", tm: "Sargyt" },
  item: { en: "Item", ru: "Наименование", tm: "Ady" },
  /// The same heading for the narrow bill, whose name column is 11 wide.
  itemShort: { en: "Item", ru: "Блюдо", tm: "Ady" },
  qty: { en: "Qty", ru: "Кол", tm: "Sany" },
  price: { en: "Price", ru: "Цена", tm: "Bahasy" },
  lineTotal: { en: "Total", ru: "Сумма", tm: "Jemi" },
  subtotal: { en: "Subtotal", ru: "Подытог", tm: "Aralyk jemi" },
  discount: { en: "Discount", ru: "Скидка", tm: "Arzanladys" },
  service: { en: "Service", ru: "Обслуживание", tm: "Hyzmat" },
  delivery: { en: "Delivery", ru: "Доставка", tm: "Eltip bermek" },
  booking: { en: "Table booking", ru: "Бронь стола", tm: "Stol brony" },
  total: { en: "TOTAL", ru: "ИТОГО", tm: "JEMI" },
  thanks: { en: "Thank you!", ru: "Спасибо!", tm: "Sag boluň!" },
  deliveryTo: { en: "DELIVERY", ru: "ДОСТАВКА", tm: "ELTIP BERMEK" },
  dineIn: { en: "DINE-IN", ru: "В ЗАЛ", tm: "ZALDA" },
  takeaway: { en: "TAKEAWAY", ru: "С СОБОЙ", tm: "ÖZI BILEN" },
  staff: { en: "STAFF", ru: "ПЕРСОНАЛ", tm: "IŞGÄRLER" },
  tableLabel: { en: "Table", ru: "Стол", tm: "Stol" },
  shiftReport: { en: "SHIFT REPORT", ru: "ОТЧЁТ О СМЕНЕ", tm: "ÇALŞYK HASABATY" },
  shiftTax: { en: "Tax", ru: "Налог", tm: "Salgyt" },
  shiftCashTaken: { en: "Paid in cash", ru: "Оплаты наличными", tm: "Nagt tölegler" },
  shiftOnCredit: { en: "On credit", ru: "В долг", tm: "Bergä" },
  shiftOpened: { en: "Opened", ru: "Открыта", tm: "Açyldy" },
  shiftClosed: { en: "Closed", ru: "Закрыта", tm: "Ýapyldy" },
  shiftCashier: { en: "Cashier", ru: "Кассир", tm: "Kassir" },
  shiftSales: { en: "SALES", ru: "ПРОДАЖИ", tm: "SATUWLAR" },
  shiftBills: { en: "Bills", ru: "Чеков", tm: "Çekler" },
  shiftAverage: { en: "Average bill", ru: "Средний чек", tm: "Ortaça çek" },
  shiftDishes: { en: "Food and drink", ru: "Блюда и напитки", tm: "Tagamlar we içgiler" },
  shiftTableTime: { en: "Table time", ru: "Время столов", tm: "Stol wagty" },
  shiftRevenue: { en: "REVENUE", ru: "ВЫРУЧКА", tm: "GIRDEJI" },
  shiftPayments: { en: "PAYMENTS", ru: "ОПЛАТЫ", tm: "TÖLEGLER" },
  shiftCash: { en: "Cash", ru: "Наличные", tm: "Nagt" },
  shiftCard: { en: "Card", ru: "Карта", tm: "Kart" },
  shiftOther: { en: "Other", ru: "Прочее", tm: "Beýlekiler" },
  shiftRefunds: { en: "Refunds", ru: "Возвраты", tm: "Yzyna gaýtarmalar" },
  shiftDebtsRepaid: { en: "Debts repaid", ru: "Погашено долгов", tm: "Üzülen bergiler" },
  shiftDrawer: { en: "CASH DRAWER", ru: "ДЕНЕЖНЫЙ ЯЩИК", tm: "PUL GUTUSY" },
  shiftOpening: { en: "At the start", ru: "На начало", tm: "Başynda" },
  shiftCashIn: { en: "Cash in", ru: "Внесения", tm: "Salnan" },
  shiftExpenses: { en: "Expenses", ru: "Расходы", tm: "Çykdajylar" },
  shiftAdvances: { en: "Salary advances", ru: "Авансы", tm: "Aýlyk öňünden" },
  shiftCashOut: { en: "Cash out", ru: "Изъятия", tm: "Alnan" },
  shiftTransfersIn: { en: "Transfers in", ru: "Принято переводом", tm: "Geçirim boýunça alnan" },
  shiftTransfersOut: { en: "Transfers out", ru: "Отдано переводом", tm: "Geçirim boýunça berlen" },
  shiftExpected: { en: "Should be", ru: "Должно быть", tm: "Bolmaly" },
  shiftCounted: { en: "Counted", ru: "Пересчитано", tm: "Sanaldy" },
  shiftShort: { en: "Short", ru: "Недостача", tm: "Ýetmezçilik" },
  shiftOver: { en: "Over", ru: "Излишек", tm: "Artykmaçlyk" },
  shiftMatches: { en: "Matches", ru: "Сходится", tm: "Gabat gelýär" },
  shiftTerminal: { en: "TERMINAL", ru: "ТЕРМИНАЛ", tm: "TERMINAL" },
  shiftNotCounted: { en: "not counted", ru: "не считали", tm: "sanalmady" },
  shiftCancelled: { en: "Cancelled orders", ru: "Отменено заказов", tm: "Ýatyrylan sargytlar" },
  shiftDishesShort: { en: "dishes", ru: "блюд", tm: "tagam" },
  shiftDishOne: { en: "dish", ru: "блюдо", tm: "tagam" },
  shiftDishFew: { en: "dishes", ru: "блюда", tm: "tagam" },
  shiftVoidedItems: {
    en: "Cancelled dishes",
    ru: "Отменено блюд",
    tm: "Ýatyrylan tagamlar",
  },
  shiftNote: { en: "Note", ru: "Заметка", tm: "Bellik" },
  shiftSignature: { en: "Signature", ru: "Подпись", tm: "Gol" },
  timeLabel: { en: "Time", ru: "Время", tm: "Wagt" },
  phone: { en: "Phone", ru: "Телефон", tm: "Telefon" },
  waiter: { en: "Waiter", ru: "Официант", tm: "Ofisiant" },
  cashier: { en: "Cashier", ru: "Кассир", tm: "Kassir" },
  cancel: { en: "** CANCEL **", ru: "** ОТМЕНА **", tm: "** GOÝBOLSUN **" },
  doNotMake: { en: "DO NOT MAKE", ru: "НЕ ГОТОВИТЬ", tm: "TAÝÝARLAMAŇ" },
  orderCancelled: {
    en: "ORDER CANCELLED",
    ru: "ЗАКАЗ ОТМЕНЁН",
    tm: "SARGYT ÝATYRYLDY",
  },
  reason: { en: "Reason", ru: "Причина", tm: "Sebäbi" },
  changed: { en: "** CHANGED **", ru: "** ИЗМЕНЕНО **", tm: "** ÜÝTGEDI **" },
  nowMake: { en: "NOW MAKE:", ru: "ТЕПЕРЬ ГОТОВИТЬ:", tm: "INDI TAÝÝARLAŇ:" },
  was: { en: "was", ru: "было", tm: "öňki" },
  note: { en: "Note", ru: "Комментарий", tm: "Bellik" },
  moved: { en: "** MOVED **", ru: "** ПЕРЕСЕЛИ **", tm: "** GEÇDILER **" },
  takeTo: { en: "TAKE TO:", ru: "НЕСТИ НА:", tm: "ELTMELI:" },
  from: { en: "was", ru: "было", tm: "öňki" },
  testPrint: { en: "TEST PRINT", ru: "ТЕСТ ПЕЧАТИ", tm: "SYNAG ÇAP" },
  paper: { en: "Paper", ru: "Бумага", tm: "Kagyz" },
  mm: { en: "mm", ru: "мм", tm: "mm" },
  columns: { en: "columns", ru: "знаков", tm: "harp" },
  testFits: {
    en: "Both frames must close at the right edge.",
    ru: "Обе рамки должны закрываться у правого края.",
    tm: "Iki çarçuwa hem sag gyrada ýapylmaly.",
  },
  courier: { en: "COURIER", ru: "КУРЬЕР", tm: "KURÝER" },
  client: { en: "Client", ru: "Клиент", tm: "Müşderi" },
  toCollect: { en: "TO COLLECT", ru: "ВЗЯТЬ С КЛИЕНТА", tm: "ALMALY" },
  alreadyPaid: { en: "PAID", ru: "ОПЛАЧЕНО", tm: "TÖLENDI" },
  byCash: { en: "cash", ru: "наличными", tm: "nagt" },
  byCard: { en: "card", ru: "картой", tm: "kart bilen" },
  toRestaurant: {
    en: "GIVE THE RESTAURANT",
    ru: "ДАТЬ РЕСТОРАНУ",
    tm: "RESTORANA BERMELI",
  },
  serve: { en: "** TO SERVE **", ru: "** К ПОДАЧЕ **", tm: "** BERMELI **" },
  readyLabel: { en: "Ready", ru: "Готово", tm: "Taýýar" },
  wasBlock: { en: "WAS:", ru: "БЫЛО:", tm: "ÖŇ:" },
  nowBlock: {
    en: "NOW - MAKE THIS:",
    ru: "СТАЛО - ГОТОВИТЬ:",
    tm: "INDI - ŞUNY TAÝÝARLAŇ:",
  },
  whatChanged: {
    en: "What changed:",
    ru: "Что изменилось:",
    tm: "Näme üýtgedi:",
  },
  qtyChange: { en: "Quantity", ru: "Количество", tm: "Sany" },
  portionChange: { en: "Portion", ru: "Порция", tm: "Porsiýa" },
  added: { en: "Added", ru: "Добавили", tm: "Goşuldy" },
  removed: { en: "Removed", ru: "Убрали", tm: "Aýryldy" },
  comment: { en: "Comment", ru: "Комментарий", tm: "Bellik" },
  none: { en: "none", ru: "нет", tm: "ýok" },
  replaces: {
    en: "REPLACES THE EARLIER TICKET",
    ru: "ЗАМЕНЯЕТ ПРЕДЫДУЩИЙ ТИКЕТ",
    tm: "ÖŇKI BILEDI ÇALŞÝAR",
  },
} as const;

/// A built-in word, ready for the roll.
///
/// Sanitised like any other text, because the Turkmen ones need it: CP866
/// has no ä, ň, ö, ş, ü or ý, and the printer answers an unknown character
/// with a question mark. Unsanitised, the stock sign-off came off the paper
/// as `Sag bolu?!` and the kitchen's cancel banner as `** GO?BOLSUN **`.
///
/// It happens here rather than at each call site so the column arithmetic
/// downstream measures the characters that will actually print.
const word = (key: keyof typeof WORDS, lang: TicketLang) =>
  sanitize(WORDS[key][lang]);

/// A name as it was ordered, in whichever language the printer prints.
///
/// Falls back to the base snapshot: a translation may be missing from the
/// menu, and rows written before the other languages were captured have only
/// this one.
/// A block of the bill a branch can style on its own.
///
/// These are the parts a manager points at, not the lines the builder emits:
/// every item row is `items`, every subtotal row is `summary`. What is left
/// out — the frame, the rules, the blank line above the QR — is structure,
/// and structure carries no styling of its own.
export type ReceiptElement =
  | "name"
  | "slogan"
  | "address"
  | "phone"
  | "order"
  | "stamp"
  | "tableHeader"
  | "items"
  | "summary"
  | "total"
  | "sloganBottom"
  | "addressBottom"
  | "phoneBottom"
  | "qrCaption"
  | "footer";

export type ReceiptSize = "NORMAL" | "TALL" | "BIG";

export interface ElementStyle {
  bold?: boolean;
  size?: ReceiptSize;
}

/// The blocks drawn inside the framed table.
///
/// Their size is not the branch's to choose. BIG doubles width as well as
/// height, which halves the columns and leaves the frame in pieces; TALL
/// keeps the columns but stretches `│` past the rules above and below, so
/// the box stops meeting at its corners. Bold changes no metrics, so bold
/// is what these blocks get — and bold is the one a manager asks for.
const FRAMED: ReadonlySet<ReceiptElement> = new Set<ReceiptElement>([
  "tableHeader",
  "items",
  "summary",
  "total",
]);

/// The bill as it printed before any of this was settable.
///
/// A branch that never opens the screen keeps exactly this, so these are
/// not neutral values — they are the old hard-coded ones, written down.
export const RECEIPT_DEFAULT_STYLES: Readonly<
  Record<ReceiptElement, Required<ElementStyle>>
> = {
  name: { bold: true, size: "BIG" },
  slogan: { bold: false, size: "NORMAL" },
  address: { bold: false, size: "NORMAL" },
  phone: { bold: false, size: "NORMAL" },
  order: { bold: false, size: "TALL" },
  stamp: { bold: false, size: "NORMAL" },
  tableHeader: { bold: true, size: "NORMAL" },
  items: { bold: false, size: "NORMAL" },
  summary: { bold: false, size: "NORMAL" },
  total: { bold: true, size: "NORMAL" },
  sloganBottom: { bold: false, size: "NORMAL" },
  addressBottom: { bold: false, size: "NORMAL" },
  phoneBottom: { bold: false, size: "NORMAL" },
  qrCaption: { bold: false, size: "NORMAL" },
  footer: { bold: false, size: "NORMAL" },
};

/// The branch's own words, and the two places on the roll they can print.
///
/// The same text either way — a cafe has one address, and writing it twice
/// is a way to have two of them. What a branch chooses is where it goes:
/// under the name, above the sign-off, or both.
export const MOVABLE_PAIRS: ReadonlyArray<
  readonly [
    top: ReceiptElement,
    bottom: ReceiptElement,
    of: "slogan" | "address" | "phone",
  ]
> = [
  ["slogan", "sloganBottom", "slogan"],
  ["address", "addressBottom", "address"],
  ["phone", "phoneBottom", "phone"],
];

/// Where each movable block prints when the branch has not said otherwise:
/// under the name, which is where all three printed before there was
/// anywhere else to put them.
export const RECEIPT_DEFAULT_PLACEMENT: Readonly<
  Partial<Record<ReceiptElement, boolean>>
> = {
  slogan: true,
  address: true,
  phone: true,
  sloganBottom: false,
  addressBottom: false,
  phoneBottom: false,
};

/// Whether this block prints at all. Only the movable six are ever absent —
/// everything else is structure or a figure the bill cannot do without.
export function printsBlock(
  design: ReceiptDesign | undefined,
  element: ReceiptElement,
): boolean {
  const fallback = RECEIPT_DEFAULT_PLACEMENT[element];
  if (fallback === undefined) return true;
  return design?.placement?.[element] ?? fallback;
}

export const RECEIPT_ELEMENTS = Object.keys(
  RECEIPT_DEFAULT_STYLES,
) as ReceiptElement[];

/// Whether this block's size is the branch's to choose, or the frame's.
export const sizeIsFree = (element: ReceiptElement): boolean =>
  !FRAMED.has(element);

/// How a branch has dressed its bill.
///
/// Everything here is text-mode: the branch's own words, and for each block
/// the weight and size the printer's built-in font can take. Nothing that
/// would need the receipt rendered as a picture.
export interface ReceiptDesign {
  /// One line under the cafe's name — a slogan, a greeting, an opening time.
  slogan?: string | null;
  address?: string | null;
  phone?: string | null;
  /// The last words before the cut. Replaces the built-in "thank you".
  footer?: string | null;
  showQr?: boolean;
  /// Per-block overrides. Anything absent keeps its default above.
  styles?: Partial<Record<ReceiptElement, ElementStyle>> | null;
  /// Which of the movable blocks print, keyed the same way. Anything absent
  /// keeps [RECEIPT_DEFAULT_PLACEMENT].
  placement?: Partial<Record<ReceiptElement, boolean>> | null;
}

const sizeCommand = (size: ReceiptSize): string =>
  size === "BIG" ? SIZE_BIG : size === "TALL" ? SIZE_TALL : SIZE_NORMAL;

/// What a block prints as, once the branch's choice is laid over the default
/// and the frame has had its say.
export function styleOf(
  design: ReceiptDesign | undefined,
  element: ReceiptElement,
): Required<ElementStyle> {
  const fallback = RECEIPT_DEFAULT_STYLES[element];
  const chosen = design?.styles?.[element];
  return {
    bold: chosen?.bold ?? fallback.bold,
    size: sizeIsFree(element) ? (chosen?.size ?? fallback.size) : fallback.size,
  };
}

/// How wide this block wraps. Double-width characters fit half as many to
/// the roll, and a slogan the printer breaks wherever the paper ends reads
/// as a fault rather than as a slogan.
const widthFor = (
  style: Required<ElementStyle>,
  L: Layout = WIDE_LAYOUT,
): number => (style.size === "BIG" ? Math.floor(L.width / 2) : L.width);

/// One line of text wearing its block's styling, reset at the end.
///
/// The commands ride on the same line as the characters they apply to.
/// Pushed as their own entry each would cost a blank line of paper.
function dress(
  style: Required<ElementStyle>,
  text: string,
  prefix = "",
): string {
  const grow = style.size === "NORMAL" ? "" : sizeCommand(style.size);
  const shrink = style.size === "NORMAL" ? "" : SIZE_NORMAL;
  return (
    prefix +
    grow +
    (style.bold ? BOLD_ON : "") +
    text +
    (style.bold ? BOLD_OFF : "") +
    shrink
  );
}

/// The bill under construction: the lines, and beside each the block it
/// belongs to.
///
/// The map is what lets the console say "that line is the total" when a
/// manager taps it, instead of the preview guessing from the words — which
/// would pick the wrong line the first time a cafe is called Jemi.
class Sheet {
  readonly lines: string[] = [];
  readonly elements: (ReceiptElement | null)[] = [];

  add(element: ReceiptElement | null, ...chunks: string[]): void {
    for (const chunk of chunks) {
      // A chunk that already carries newlines is several lines of paper and
      // has to be counted as several, or every tag after it slips by one.
      // Splitting is safe for the styling too: the opening command sits on
      // the first line and the reset on the last, which is exactly how the
      // printer reads them.
      for (const line of chunk.split("\n")) {
        this.lines.push(line);
        this.elements.push(element);
      }
    }
  }
}

export interface TicketName {
  nameSnapshot: string;
  nameRuSnapshot?: string | null;
  nameTmSnapshot?: string | null;
}

export function named(name: TicketName, lang: TicketLang): string {
  const translated =
    lang === "ru"
      ? name.nameRuSnapshot
      : lang === "tm"
        ? name.nameTmSnapshot
        : null;
  return translated?.trim() ? translated : name.nameSnapshot;
}

// ---------------------------------------------------------------------------
// Text
// ---------------------------------------------------------------------------

/// Characters a thermal printer has no glyph for, mapped to ones it does.
/// A typographic dash written straight to the roll comes out as garbage —
/// the printer reads bytes in a single-byte code page, not UTF-8.
const TRANSLITERATIONS: Record<string, string> = {
  "—": "-",
  "–": "-",
  "−": "-",
  "‘": "'",
  "’": "'",
  "‚": ",",
  "“": '"',
  "”": '"',
  "„": '"',
  "…": "...",
  " ": " ",
  "•": "*",
  "·": "-",
  // Turkish letters that are not in the Turkmen alphabet, and that no page
  // this printer is driven with carries. The Turkmen letters used to be in
  // here too — see LATIN2_BYTE, which is where they went.
  ı: "i",
  İ: "I",
  ğ: "g",
  Ğ: "G",
};

/// Customer/staff free-text (item + order notes, names) is attacker-influenced
/// — notably from the unauthenticated table tablet. Strip every control byte
/// so it can't smuggle raw ESC/POS commands (cut, open cash drawer, feed the
/// whole roll) into a ticket. Printable chars and spaces only; the builder
/// adds its own line breaks.
export function sanitize(text: string): string {
  let out = "";
  for (const char of text) {
    out += TRANSLITERATIONS[char] ?? char;
  }
  // eslint-disable-next-line no-control-regex
  return out.replace(/[\x00-\x1f\x7f]/g, " ").trimEnd();
}

/// The box-drawing glyphs PC866 carries, which is what lets a receipt have a
/// real ruled table rather than rows of dashes.
const CP866_BOX: Record<string, number> = {
  "─": 0xc4,
  "│": 0xb3,
  "┌": 0xda,
  "┬": 0xc2,
  "┐": 0xbf,
  "├": 0xc3,
  "┼": 0xc5,
  "┤": 0xb4,
  "└": 0xc0,
  "┴": 0xc1,
  "┘": 0xd9,
};

/// PC866 high range for the Russian alphabet and the box-drawing set.
/// Everything else in a ticket is ASCII, which the code page shares with
/// UTF-8 byte for byte.
function cp866Byte(codePoint: number): number | null {
  const box = CP866_BOX[String.fromCodePoint(codePoint)];
  if (box !== undefined) return box;
  if (codePoint >= 0x410 && codePoint <= 0x42f) return codePoint - 0x410 + 0x80; // А..Я
  if (codePoint >= 0x430 && codePoint <= 0x43f) return codePoint - 0x430 + 0xa0; // а..п
  if (codePoint >= 0x440 && codePoint <= 0x44f) return codePoint - 0x440 + 0xe0; // р..я
  if (codePoint === 0x401) return 0xf0; // Ё
  if (codePoint === 0x451) return 0xf1; // ё
  return null;
}

/// The Turkmen alphabet, in PC852.
///
/// No single page this printer has holds everything the bill needs. PC866
/// carries Cyrillic and the glyphs the table is ruled with, but none of
/// ä ň ö ş ü ý. PC852 carries all six and no Cyrillic. So a ticket uses
/// both and says which as it goes.
///
/// ž and ç are here because they are Turkmen letters too. ı İ ğ Ğ are not —
/// they are Turkish, no page in use carries them, and they stay
/// transliterated.
///
/// The box-drawing glyphs are listed as well, at the same bytes PC866 puts
/// them. They cost nothing to include and they save a page change in the
/// middle of every framed row with a Turkmen dish name in it — which, on a
/// Turkmen bill, is most of them.
const CP852_BYTE: Record<string, number> = {
  ä: 0x84,
  Ä: 0x8e,
  ň: 0xe5,
  Ň: 0xd5,
  ö: 0x94,
  Ö: 0x99,
  ş: 0xad,
  Ş: 0xb8,
  ü: 0x81,
  Ü: 0x9a,
  ý: 0xec,
  Ý: 0xed,
  ž: 0xa7,
  Ž: 0xa6,
  ç: 0x87,
  Ç: 0x80,
  ...CP866_BOX,
};

/// The pages a ticket is printed from, in the order they are tried for a
/// character neither the current page nor ASCII can carry.
const PAGES: {
  id: number;
  byteFor: (char: string, code: number) => number | null;
}[] = [
  { id: PAGE_866, byteFor: (_char, code) => cp866Byte(code) },
  { id: PAGE_852, byteFor: (char) => CP852_BYTE[char] ?? null },
];

/// Turns a built ticket into the bytes the printer expects, changing code
/// page as the characters need it.
///
/// ASCII is the same byte in every page the printer has, so it never forces
/// a change — which is what keeps `Her ertir - taze nahar` to one change
/// rather than one per letter. Anything neither page carries becomes '?'
/// rather than a multi-byte sequence the printer would read as two pieces of
/// nonsense.
export function encodeTicket(
  ticket: string,
  model?: PrinterModel | string | null,
): Buffer {
  if (printerModelOf(model) === "zywell") return encodeForZywell(ticket);
  const chars = Array.from(ticket);
  const bytes: number[] = [];

  // Which page the printer is on. Unknown to begin with, and the builder's
  // own commands are read as they go past: `ESC @` puts the printer back to
  // whatever it was configured with, and `ESC t n` is the builder choosing
  // a page. Without reading those, this would select a page the printer is
  // already on, at the head of every ticket.
  let page: number | null = null;

  const select = (wanted: number): void => {
    if (page === wanted) return;
    bytes.push(0x1b, 0x74, wanted);
    page = wanted;
  };

  for (let i = 0; i < chars.length; i++) {
    const code = chars[i].codePointAt(0)!;

    if (code < 0x80) {
      if (code === 0x1b && chars[i + 1] === "@") page = null;
      if (code === 0x1b && chars[i + 1] === "t" && i + 2 < chars.length) {
        page = chars[i + 2].charCodeAt(0);
      }
      bytes.push(code);
      continue;
    }

    // Stay where we are when the page we are on can print it. Both pages
    // carry the table's rules at the same bytes, so a framed row with a
    // Turkmen name in it prints on one page instead of changing at every
    // cell wall.
    const here = PAGES.find((candidate) => candidate.id === page);
    const staying = here?.byteFor(chars[i], code) ?? null;
    if (staying !== null) {
      bytes.push(staying);
      continue;
    }

    const elsewhere = PAGES.map((candidate) => ({
      id: candidate.id,
      byte: candidate.byteFor(chars[i], code),
    })).find((candidate) => candidate.byte !== null);

    if (elsewhere) {
      select(elsewhere.id);
      bytes.push(elsewhere.byte!);
      continue;
    }

    bytes.push(0x3f);
  }

  return Buffer.from(bytes);
}

// ---------------------------------------------------------------------------
// Printer models
// ---------------------------------------------------------------------------

/// Who made the printer, as far as the code pages go. Xprinter (and most
/// printers like it) switch with `ESC t`: 17 is PC866, 18 PC852. Zywell
/// numbers its pages differently and has no number that brings Cyrillic back:
/// checked on a Zywell at Lounge Bar, 27 Nov 2026, by printing the same bytes
/// on every page.
export type PrinterModel = "xprinter" | "zywell";
export const PRINTER_MODELS: readonly PrinterModel[] = ["xprinter", "zywell"];

/// Anything that is not a Zywell prints as an Xprinter: an unknown value
/// written by some newer code should get the ticket every printer used to get.
export const printerModelOf = (value?: string | null): PrinterModel =>
  value === "zywell" ? "zywell" : "xprinter";

/// Zywell's Latin page: the PC852 bytes of CP852_BYTE print right on it,
/// the single box-drawing lines included.
const ZYWELL_LATIN_PAGE = 2;

/// Zywell's PC866, by its own number. The first Zywell we had (Lounge Bar's
/// till, firmware 2022) is set to start on it, so nothing had to be said; the
/// kitchen ones bought later (firmware 2025) start on Page0, PC437, and printed
/// every Russian letter as a box-drawing glyph (5 Dec 2026: both self-tests,
/// "Default code page: Page37" on the till, "Page0" in the kitchen). Chosen
/// after every reset now, so a Zywell prints Russian whatever it starts on.
const ZYWELL_CYRILLIC_PAGE = 37;

/// The Turkmen letters with their marks taken off — what a Turkmen word
/// becomes on a line that also has Russian in it, where the Zywell has to
/// stay on its Cyrillic page.
const TURKMEN_PLAIN: Record<string, string> = {
  ä: "a",
  Ä: "A",
  ň: "n",
  Ň: "N",
  ö: "o",
  Ö: "O",
  ş: "s",
  Ş: "S",
  ü: "u",
  Ü: "U",
  ý: "y",
  Ý: "Y",
  ž: "z",
  Ž: "Z",
  ç: "c",
  Ç: "C",
};

/// One piece of a built ticket: a printer command (copied as it is, and
/// read for the state it sets), a character of text, or the end of a line.
type ZyToken =
  | { kind: "cmd"; bytes: number[] }
  | { kind: "char"; char: string; code: number }
  | { kind: "nl" };

/// Splits a ticket into commands, characters and line ends.
///
/// Commands are recognised by their own length, so a byte inside one — the
/// length of a QR's URL can be 0x0a — is never taken for a line end.
function zyTokens(ticket: string): ZyToken[] {
  const chars = Array.from(ticket);
  const out: ZyToken[] = [];
  const raw = (from: number, n: number) =>
    chars.slice(from, from + n).map((c) => c.charCodeAt(0) & 0xff);
  let i = 0;
  while (i < chars.length) {
    const c = chars[i];
    const next = chars[i + 1];
    if (c === ESC && next !== undefined) {
      // ESC @ / ESC 2 / ESC m take nothing, ESC B (the buzzer) two; the rest
      // the builder sends take one byte.
      const n =
        next === "@" || next === "2" || next === "m" ? 2 : next === "B" ? 4 : 3;
      out.push({ kind: "cmd", bytes: raw(i, n) });
      i += n;
      continue;
    }
    if (c === FS && next !== undefined) {
      out.push({ kind: "cmd", bytes: raw(i, 2) });
      i += 2;
      continue;
    }
    if (c === GS && next === "!") {
      out.push({ kind: "cmd", bytes: raw(i, 3) });
      i += 3;
      continue;
    }
    if (c === GS && next === "(" && i + 4 < chars.length) {
      // GS ( k pL pH and pL + pH·256 bytes of data.
      const len =
        (chars[i + 3].charCodeAt(0) & 0xff) +
        (chars[i + 4].charCodeAt(0) & 0xff) * 256;
      out.push({ kind: "cmd", bytes: raw(i, 5 + len) });
      i += 5 + len;
      continue;
    }
    if (c === "\n") {
      out.push({ kind: "nl" });
      i += 1;
      continue;
    }
    out.push({ kind: "char", char: c, code: c.codePointAt(0)! });
    i += 1;
  }
  return out;
}

const isCyrillic = (code: number) =>
  (code >= 0x410 && code <= 0x44f) || code === 0x401 || code === 0x451;

/// A ticket for a Zywell.
///
/// After `ESC @` a Zywell stands on PC866: Russian and the table's rules
/// print right. The Turkmen letters are on its page 2, and no `ESC t` takes
/// it back to Cyrillic — only another `ESC @`, which also forgets alignment,
/// bold, size and line spacing and drops whatever is on the line so far. So
/// the page is chosen per line, at the start of the line:
///
/// - a line with Russian in it prints on PC866, its Turkmen letters (if any)
///   without their marks;
/// - a line with Turkmen letters and no Russian prints on page 2;
/// - a line with neither stays where the printer is — the rules have the
///   same bytes on both pages.
///
/// Coming back to PC866 is `ESC @`, then everything the ticket had set so
/// far set again. The builder's own `ESC t` are dropped: on a Zywell its
/// numbers mean other pages.
function encodeForZywell(ticket: string): Buffer {
  const tokens = zyTokens(ticket);
  const bytes: number[] = [];

  // What the ticket has set, as of the end of the last line written.
  let align = 0;
  let bold = 0;
  let size = 0;
  let spacing: number | null = null; // null = the printer's default
  let latin = false; // on page 2 (true) or on PC866 after a reset (false)

  const track = (cmd: number[]) => {
    const [a, b, n] = cmd;
    if (a === 0x1b && b === 0x40) {
      align = 0;
      bold = 0;
      size = 0;
      spacing = null;
      latin = false;
    } else if (a === 0x1b && b === 0x61) align = n;
    else if (a === 0x1b && b === 0x45) bold = n;
    else if (a === 0x1b && b === 0x33) spacing = n;
    else if (a === 0x1b && b === 0x32) spacing = null;
    else if (a === 0x1d && b === 0x21) size = n;
  };

  const backToCyrillic = () => {
    bytes.push(0x1b, 0x40, 0x1c, 0x2e, 0x1b, 0x74, ZYWELL_CYRILLIC_PAGE);
    if (align) bytes.push(0x1b, 0x61, align);
    if (bold) bytes.push(0x1b, 0x45, bold);
    if (size) bytes.push(0x1d, 0x21, size);
    if (spacing !== null) bytes.push(0x1b, 0x33, spacing);
    latin = false;
  };

  let start = 0;
  while (start < tokens.length) {
    let end = start;
    while (end < tokens.length && tokens[end].kind !== "nl") end++;
    const line = tokens.slice(start, end);

    const chars = line.filter(
      (t): t is Extract<ZyToken, { kind: "char" }> => t.kind === "char",
    );
    const russian = chars.some((t) => isCyrillic(t.code));
    const turkmen = chars.some((t) => TURKMEN_PLAIN[t.char] !== undefined);
    // A reset at the head of the line puts the printer on PC866 anyway, so
    // the line needs no switching of its own before it.
    const resetFirst =
      line[0]?.kind === "cmd" &&
      line[0].bytes[0] === 0x1b &&
      line[0].bytes[1] === 0x40;
    const wantLatin = !russian && turkmen;

    if (!resetFirst) {
      if (russian && latin) backToCyrillic();
      else if (wantLatin && !latin) {
        bytes.push(0x1b, 0x74, ZYWELL_LATIN_PAGE);
        latin = true;
      }
    }

    let switchedAfterReset = false;
    for (const t of line) {
      if (t.kind === "cmd") {
        // The builder's code-page choice is for an Xprinter.
        if (t.bytes[0] === 0x1b && t.bytes[1] === 0x74) continue;
        bytes.push(...t.bytes);
        track(t.bytes);
        // A reset leaves the printer on whatever page it was set to start on.
        if (t.bytes[0] === 0x1b && t.bytes[1] === 0x40)
          bytes.push(0x1b, 0x74, ZYWELL_CYRILLIC_PAGE);
        continue;
      }
      if (t.kind !== "char") continue;
      if (wantLatin && !latin && !switchedAfterReset) {
        // The reset at the head of the line left the printer on PC866.
        bytes.push(0x1b, 0x74, ZYWELL_LATIN_PAGE);
        latin = true;
        switchedAfterReset = true;
      }
      if (t.code < 0x80) {
        bytes.push(t.code);
        continue;
      }
      const shown = latin ? t.char : (TURKMEN_PLAIN[t.char] ?? t.char);
      const code = shown.codePointAt(0)!;
      if (code < 0x80) {
        bytes.push(code);
        continue;
      }
      const byte = latin ? CP852_BYTE[shown] : cp866Byte(code);
      bytes.push(byte ?? 0x3f);
    }

    if (end < tokens.length) bytes.push(0x0a);
    start = end + 1;
  }

  return Buffer.from(bytes);
}

/// Splits a long line across the roll on word boundaries.
function wrap(text: string, width: number = ROLL_WIDTH): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  const out: string[] = [];
  let line = "";
  for (const word of words) {
    if (line.length === 0) {
      line = word;
    } else if (line.length + 1 + word.length <= width) {
      line += " " + word;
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

/// One item as rows of the ruled table. The name wraps inside its column and
/// the figures stay on the first line, beside the item they belong to.
function itemRows(
  L: Layout,
  name: string,
  qty: string,
  price: string,
  total: string,
): string[] {
  const COLS = L.cols;
  const chunks = wrap(sanitize(name), COLS[0] - PAD);
  if (chunks.length === 0) chunks.push("");
  if (!L.priced) {
    // No price column on the narrow roll: the figure goes under the name,
    // and only when it differs from the sum beside it.
    const rows = chunks.map((chunk, index) =>
      framed([
        cell(chunk, COLS[0], "left"),
        cell(index === 0 ? qty : "", COLS[1], "right"),
        cell(index === 0 ? total : "", COLS[2], "right"),
      ]),
    );
    if (qty !== "1") rows.push(...detailRows(L, `${qty} * ${price}`));
    return rows;
  }
  return chunks.map((chunk, index) =>
    framed([
      cell(chunk, COLS[0], "left"),
      cell(index === 0 ? qty : "", COLS[1], "right"),
      cell(index === 0 ? price : "", COLS[2], "right"),
      cell(index === 0 ? total : "", COLS[3], "right"),
    ]),
  );
}

/// The figure cells of a row with nothing in them but the last, which holds
/// `last` — the shape of every row under an item, whichever paper.
const figureCells = (L: Layout, last = ""): string[] =>
  L.cols
    .slice(1)
    .map((w, i, all) => cell(i === all.length - 1 ? last : "", w, "right"));

/// What an offer took off the item above: indented like a detail, but with
/// the money in the last column — the one a guest runs a finger down.
function discountRows(L: Layout, label: string, amount: string): string[] {
  const chunks = wrap(sanitize(label), L.cols[0] - PAD - 2);
  if (chunks.length === 0) chunks.push("");
  return chunks.map((chunk, index, all) =>
    framed([
      cell(`  ${chunk}`, L.cols[0], "left"),
      ...figureCells(L, index === all.length - 1 ? amount : ""),
    ]),
  );
}

/// A line under an item — an extra, or a combo slot — indented in the name
/// column with the figure columns left empty.
function detailRows(L: Layout, text: string): string[] {
  return wrap(sanitize(text), L.cols[0] - PAD - 2).map((chunk) =>
    framed([cell("  " + chunk, L.cols[0], "left"), ...figureCells(L)]),
  );
}

/// A summary line below the items: a label, and one wide amount cell.
function summaryRow(L: Layout, label: string, amount: string): string[] {
  const SUMMARY_COLS = L.summaryCols;
  // An amount too long for its cell would be clipped — a total with its
  // last digits cut off. On the narrow roll it takes the row below instead.
  const room = SUMMARY_COLS[1] - PAD;
  const chunks = wrap(sanitize(label), SUMMARY_COLS[0] - PAD);
  if (amount.length > room) {
    return [
      ...chunks.map((chunk) =>
        framed([
          cell(chunk, SUMMARY_COLS[0], "left"),
          cell("", SUMMARY_COLS[1], "right"),
        ]),
      ),
      framed([cell(amount, SUMMARY_COLS[0] + SUMMARY_COLS[1] + 1, "right")]),
    ];
  }
  return chunks.map((chunk, index, all) =>
    framed([
      cell(chunk, SUMMARY_COLS[0], "left"),
      cell(index === all.length - 1 ? amount : "", SUMMARY_COLS[1], "right"),
    ]),
  );
}

const rule = (char = "-", L: Layout = WIDE_LAYOUT) => char.repeat(L.width);

// ---------------------------------------------------------------------------
// The item table
// ---------------------------------------------------------------------------

/// Column widths of the ruled tables are in [Layout]: the columns and the
/// verticals between and around them fill the roll exactly. Each cell keeps a
/// space of padding on either side, so the text it holds is two narrower than
/// the column. The summary rows below the items merge the figure columns into
/// one wide amount, which is where a total with its currency fits. The
/// kitchen ticket is two columns: how many, and what — a cook reads down the
/// quantity and across the name, so the name gets everything left over.
const PAD = 2;

type Align = "left" | "right";

/// One cell: the text, padded inside its column and clipped if it still does
/// not fit — a cell that overflows would push the whole frame out of true.
function cell(text: string, width: number, align: Align): string {
  const room = width - PAD;
  const clipped = text.length > room ? text.slice(0, room) : text;
  const padded =
    align === "right" ? clipped.padStart(room) : clipped.padEnd(room);
  return ` ${padded} `;
}

const framed = (cells: string[]) => `│${cells.join("│")}│`;

/// A horizontal rule across the frame. `joints` names the piece to draw where
/// each vertical meets it, so a divider can also merge columns.
function frameRule(
  widths: number[],
  left: string,
  joint: string,
  right: string,
): string {
  return left + widths.map((w) => "─".repeat(w)).join(joint) + right;
}

const tableTop = (L: Layout) => frameRule(L.cols, "┌", "┬", "┐");
/// Under the heading, and between one item and the next: an item can run to
/// several lines, so without a rule two of them read as one.
const tableDivider = (L: Layout) => frameRule(L.cols, "├", "┼", "┤");
/// Where the item rows end and the summary begins: the figure columns close
/// and become one.
const tableMergeRule = (L: Layout) =>
  "├" +
  "─".repeat(L.cols[0]) +
  "┼" +
  L.cols
    .slice(1)
    .map((w) => "─".repeat(w))
    .join("┴") +
  "┤";
const tableBottom = (L: Layout) => frameRule(L.summaryCols, "└", "┴", "┘");
/// Рамка счёта, который начинается сразу с итогов: за одно время игры, без
/// единого блюда. Пустая таблица блюд с шапкой и «Подытог 0.00» на такой
/// бумаге выглядела поломкой принтера.
const summaryTop = (L: Layout) => frameRule(L.summaryCols, "┌", "┬", "┐");

const kitchenTop = (L: Layout) => frameRule(L.kitchenCols, "┌", "┬", "┐");
const kitchenDivider = (L: Layout) => frameRule(L.kitchenCols, "├", "┼", "┤");
/// Where the items end and the order's note begins: the two columns close
/// into one.
const kitchenMergeRule = (L: Layout) =>
  "├" + "─".repeat(L.kitchenCols[0]) + "┴" + "─".repeat(L.kitchenCols[1]) + "┤";
const kitchenBottom = (L: Layout) => frameRule(L.kitchenWide, "└", "┴", "┘");
const summaryRule = (L: Layout) => frameRule(L.summaryCols, "├", "┼", "┤");

/// Day and time in one short, unambiguous piece. `toLocaleString` follows the
/// server's locale, which puts an American date on a Turkmen counter.
/// Just the time — a kitchen ticket is on the rail for half an hour.
function clock(at: Date = new Date()): string {
  const pad = (n: number) => `${n}`.padStart(2, "0");
  return `${pad(at.getHours())}:${pad(at.getMinutes())}`;
}

/// The day as dd.MM.yyyy, in the same local time as `clock`.
function day(at: Date = new Date()): string {
  const pad = (n: number) => `${n}`.padStart(2, "0");
  return `${pad(at.getDate())}.${pad(at.getMonth() + 1)}.${at.getFullYear()}`;
}

function stamp(at: Date = new Date()): string {
  const pad = (n: number) => `${n}`.padStart(2, "0");
  return (
    `${pad(at.getDate())}.${pad(at.getMonth() + 1)}.${at.getFullYear()} ` +
    `${pad(at.getHours())}:${pad(at.getMinutes())}`
  );
}

/// Where the order is going. A cook reads the rail in seconds and has to tell
/// a table from a courier bag without hunting for the table number — and an
/// order with no table is not automatically a delivery, it can be takeaway.
export type TicketOrderType = "DINE_IN" | "TAKEAWAY" | "DELIVERY" | "STAFF";

const orderTypeWord = (type: TicketOrderType, lang: TicketLang) =>
  word(
    type === "DELIVERY"
      ? "deliveryTo"
      : type === "TAKEAWAY"
        ? "takeaway"
        : type === "STAFF"
          ? "staff"
          : "dineIn",
    lang,
  );

/// The word for an order kind on paper, for notices that name where an order
/// went (a move off a table to «С собой»). Exported for the move notice.
export const ticketOrderTypeWord = orderTypeWord;

/// `Order #12` and the table it belongs to, as one line the eye can scan.
///
/// The number is the public one (1…100, see `publicOrderNumber`): the full
/// running number means nothing to a cook or a guest.
const orderLine = (
  orderNumber: number,
  lang: TicketLang,
  tableLabel?: string,
) =>
  `${word("order", lang)} #${publicOrderNumber(orderNumber)}${tableLabel ? "  " + sanitize(tableLabel) : ""}`;

/// Setup bytes belong on the same line as the text they style. Emitting them
/// as their own entry costs a blank line of paper each — three of them stacked
/// above the branch name before this was written this way.
const START = INIT + CANCEL_CHINESE + CODEPAGE_866;

/// The slogan, the address and the phone, in the half of the roll they were
/// put in.
///
/// The words come from one field apiece however many places they print, so a
/// cafe that moves its address from the top to the bottom does not have to
/// type it again — and cannot end up with two different addresses on one
/// bill.
function branchWords(
  sheet: Sheet,
  design: ReceiptDesign | undefined,
  half: "top" | "bottom",
  L: Layout,
): void {
  const before = sheet.lines.length;

  for (const [top, bottom, of] of MOVABLE_PAIRS) {
    const element = half === "top" ? top : bottom;
    if (!printsBlock(design, element)) continue;

    const text = clean(design?.[of]);
    if (text === null) continue;

    const style = styleOf(design, element);
    for (const chunk of wrap(text, widthFor(style, L))) {
      // Centred in both halves. At the top the header is already centred and
      // this changes nothing; at the foot the table has just set the printer
      // back to the left, and the same words left-aligned under a bill they
      // were centred above reads as two different addresses.
      sheet.add(
        element,
        dress(style, chunk, half === "bottom" ? ALIGN_CENTER : ""),
      );
    }
  }

  // Put the printer back where the rest of the foot expects it. Left to
  // itself, centring would run on into the sign-off and the QR caption,
  // which set their own.
  if (half === "bottom" && sheet.lines.length > before) {
    sheet.lines[sheet.lines.length - 1] += ALIGN_LEFT;
  }
}

function header(
  sheet: Sheet,
  title: string,
  orderNumber: number,
  lang: TicketLang,
  tableLabel?: string,
  design?: ReceiptDesign,
  /// Who served and who billed, ready to print. Empty on a kitchen ticket:
  /// the rail knows who sent it and has no room to spare.
  staff: string[] = [],
  L: Layout = WIDE_LAYOUT,
): void {
  sheet.add(
    "name",
    dress(
      styleOf(design, "name"),
      sanitize(title).toUpperCase(),
      START + ALIGN_CENTER,
    ),
  );

  // The branch's own words, between the name and the order — whichever of
  // them the branch put up here. Each is wrapped to the roll rather than
  // cut: a slogan the printer truncates mid-word reads as a fault, not as a
  // slogan.
  //
  // Three blocks rather than one "contact": each has a field of its own in
  // the console, and a manager who wants the phone loud enough to read
  // across a counter should not have to make the street address loud with
  // it.
  branchWords(sheet, design, "top", L);

  sheet.add(
    "order",
    dress(styleOf(design, "order"), orderLine(orderNumber, lang, tableLabel)),
  );
  sheet.add("stamp", dress(styleOf(design, "stamp"), stamp()));

  // With the date rather than at the foot: it is the same kind of fact — who
  // and when — and a guest looking for a name should not have to read past
  // their own total to find it.
  //
  // Untagged on purpose. Every tagged block is one a manager can restyle from
  // the design screen, and a new one there means a new column on both
  // backends; these ride on the stamp's styling instead.
  for (const line of staff) {
    sheet.add(null, dress(styleOf(design, "stamp"), line));
  }

  sheet.add(null, ALIGN_LEFT + rule("=", L));
}

/// Branch-supplied text, ready for the roll — or null when there is none.
///
/// Sanitised like any other free text: this arrives from a console field and
/// must not be able to smuggle a cut or a drawer-open into the header.
function clean(value: string | null | undefined): string | null {
  if (!value) return null;
  const text = sanitize(value).trim();
  return text.length > 0 ? text : null;
}

// ---------------------------------------------------------------------------
// Tickets
// ---------------------------------------------------------------------------

/// One line of an order as the kitchen reads it: the quantity and name big
/// enough to catch at a glance, its context, options and note under it.
export interface KitchenLine {
  name: string;
  quantity: number;
  note?: string | null;
  details: string[];
  /// Where this line came from, when that is not the line itself — the combo
  /// and slot a dish was chosen for. Small, under the name: the cook makes the
  /// dish, and needs the combo only to know it plates with something else.
  context?: string | null;
}

/// One item as rows of the kitchen table: the dish on the left, how many of
/// it on the right (Rasul, 21 Dec 2026), its context, options and note
/// indented underneath the name.
///
/// The name keeps the double height the plain list gave it (Rasul, 16 Dec
/// 2026: names on the kitchen stations are too small). `GS ! 1` stretches
/// the letters upward and leaves the line its columns, so the verticals of
/// this row still stand over the ones above it — which is why the whole row
/// is wrapped rather than the cell: escape bytes have no width on paper but
/// plenty in `padEnd`, and counting them pushes every vertical out of true.
/// What the dish is made of stays small: a cook finds the dish by its name
/// and reads the details once they have found it.
function kitchenLines(L: Layout, item: KitchenLine): string[] {
  const KITCHEN_COLS = L.kitchenCols;
  const nameWidth = KITCHEN_COLS[0] - PAD;
  const rows: string[] = [];

  const title = wrap(sanitize(item.name), nameWidth);
  if (title.length === 0) title.push("");
  title.forEach((chunk, index) => {
    const row = framed([
      cell(chunk, KITCHEN_COLS[0], "left"),
      // The count on the first line of the name only: a dish whose name runs
      // onto a second line is still one dish, and the figure repeated under
      // itself would read as another.
      cell(index === 0 ? `${item.quantity}` : "", KITCHEN_COLS[1], "right"),
    ]);
    rows.push(SIZE_TALL + row + SIZE_NORMAL);
  });

  const under = (text: string, bold = false) => {
    for (const chunk of wrap(sanitize(text), nameWidth - 2)) {
      const body = cell("  " + chunk, KITCHEN_COLS[0], "left");
      rows.push(
        framed([
          bold ? BOLD_ON + body + BOLD_OFF : body,
          cell("", KITCHEN_COLS[1], "left"),
        ]),
      );
    }
  };

  if (item.context != null) under(`(${item.context})`);
  for (const detail of item.details) under(detail);
  // A guest's wish stays bold: it is the one thing a cook must not miss.
  if (item.note != null && item.note.trim().length > 0) {
    under(`! ${item.note}`, true);
  }

  return rows;
}

/// Every dish of a ticket as one table: a head naming the columns, a rule
/// between dishes so two of them never read as one, and a closing rule.
function kitchenTable(
  L: Layout,
  lang: TicketLang,
  items: KitchenLine[],
): string[] {
  if (items.length === 0) return [];
  const rows: string[] = [
    kitchenTop(L),
    framed([
      cell(word("item", lang), L.kitchenCols[0], "left"),
      cell(word("qty", lang), L.kitchenCols[1], "right"),
    ]),
  ];
  items.forEach((item) => {
    rows.push(kitchenDivider(L), ...kitchenLines(L, item));
  });
  rows.push(frameRule(L.kitchenCols, "└", "┴", "┘"));
  return rows;
}

/// One dish as a loud standalone line, for the cancel and amend notices.
///
/// Those are not tables: each is a single instruction a cook has to catch
/// from across the pass, so the dish keeps the double height that the order
/// ticket gave up for the sake of fitting long names on one line.
function calloutLines(L: Layout, item: KitchenLine): string[] {
  const lines: string[] = [];
  for (const chunk of wrap(
    `${item.quantity} ${sanitize(item.name)}`,
    L.width,
  )) {
    lines.push(SIZE_TALL + chunk + SIZE_NORMAL);
  }
  for (const detail of item.details) {
    for (const chunk of wrap(`- ${sanitize(detail)}`, L.width - 3)) {
      lines.push("   " + chunk);
    }
  }
  if (item.note != null && item.note.trim().length > 0) {
    for (const chunk of wrap(`! ${sanitize(item.note)}`, L.width - 3)) {
      lines.push(BOLD_ON + "   " + chunk + BOLD_OFF);
    }
  }
  return lines;
}

/// Lines in tall bold letters, the size the kitchen ticket's head uses.
function tallLines(L: Layout, text: string): string[] {
  return wrap(text, L.width).map(
    (chunk) => SIZE_TALL + BOLD_ON + chunk + BOLD_OFF + SIZE_NORMAL,
  );
}

/// The kitchen ticket's head (Lounge Bar, 6 Dec 2026), shared by the order
/// ticket and the cancel tickets so a cook reads them the same way: the
/// number big and bold on the left, then the table — without the hall — or
/// the kind of order, and the time with the date after it (8 Dec 2026), in
/// tall bold letters, then a rule.
function kitchenHead(
  L: Layout,
  lang: TicketLang,
  orderNumber: number,
  tableLabel?: string,
  orderType?: TicketOrderType,
): string[] {
  const lines = [
    SIZE_BIG +
      BOLD_ON +
      `#${publicOrderNumber(orderNumber)}` +
      BOLD_OFF +
      SIZE_NORMAL,
  ];
  if (tableLabel) {
    // The service passes "Hall / Table" when the branch has several halls;
    // the kitchen wants the table only.
    const parts = sanitize(tableLabel).split(" / ");
    lines.push(
      ...tallLines(
        L,
        `${word("tableLabel", lang)}: ${parts[parts.length - 1]}`,
      ),
    );
  } else if (orderType) {
    lines.push(...tallLines(L, orderTypeWord(orderType, lang)));
  }
  const now = new Date();
  lines.push(
    ...tallLines(L, `${word("timeLabel", lang)}: ${clock(now)} ${day(now)}`),
    rule("=", L),
  );
  return lines;
}

/// One dish the way the kitchen ticket prints it: "2 Plov" in tall letters,
/// what it was made with and its context indented under it, the guest's wish
/// bold, and an empty line after so the next dish stands apart.
///
/// Двойная высота, а не двойной размер (Расул, 16 дек 2026: на кухонных
/// станциях названия слишком мелкие). `GS ! 1` тянет буквы вверх и оставляет
/// в строке те же 48 колонок, поэтому длинные названия переносятся там же,
/// где переносились: это та самая причина, по которой в декабре от крупного
/// шрифта отказались — он удваивал и ширину, и «Плов по-узбекски с бараниной»
/// уезжал на вторую строку.
///
/// Состав и опции остаются мелкими: повар ищет глазами блюдо, а подробности
/// читает, уже найдя его.
function kitchenDish(L: Layout, item: KitchenLine): string[] {
  const lines: string[] = [];
  for (const chunk of wrap(
    `${item.quantity} ${sanitize(item.name)}`,
    L.width,
  )) {
    lines.push(SIZE_TALL + chunk + SIZE_NORMAL);
  }
  const under = (text: string, bold = false) => {
    for (const chunk of wrap(sanitize(text), L.width - 2)) {
      lines.push(bold ? BOLD_ON + "  " + chunk + BOLD_OFF : "  " + chunk);
    }
  };
  if (item.context != null) under(`(${item.context})`);
  for (const detail of item.details) under(detail);
  // A guest's wish stays bold: it is the one thing a cook must not miss.
  if (item.note != null && item.note.trim().length > 0)
    under(`! ${item.note}`, true);
  lines.push("");
  return lines;
}

export function buildTicket(params: {
  stationName: string;
  orderNumber: number;
  lang: TicketLang;
  tableLabel?: string;
  /// Hall, counter or courier. Printed loud under the order number.
  orderType?: TicketOrderType;
  items: KitchenLine[];
  /// What the guest asked for about the order as a whole — not about any one
  /// dish. It reached the bill and never the kitchen, which is the one place
  /// that has to act on it.
  orderNote?: string | null;
  /// The paper this printer takes, in mm. Absent or 80 is the 48-column
  /// roll every printer had before; 58 lays the ticket out on 32.
  paperWidth?: number | null;
}): string {
  const lang = params.lang;
  const L = layoutFor(params.paperWidth);
  // Минимум слов, всё важное крупно. Повар читает рельс за секунды:
  // номер, куда (стол / с собой / доставка), когда, что и сколько, и
  // пожелания. Без названия станции (принтер и так стоит на ней) и без даты
  // (тикет живёт полчаса). Блюда таблицей: название слева, количество справа
  // (Расул, 21 дек 2026) — колонка цифр отделяет «сколько» от «чего», а
  // рамка не даёт двум блюдам прочитаться как одно.
  // Шапка слева (Lounge Bar, 6 дек 2026): номер крупно и жирно, стол — без
  // зала — или тип заказа и время высокими жирными буквами; блюда ниже
  // обычным шрифтом.
  const lines = kitchenHead(
    L,
    lang,
    params.orderNumber,
    params.tableLabel,
    params.orderType,
  );
  lines[0] = START + ALIGN_LEFT + lines[0];
  lines.push(...kitchenTable(L, lang, params.items));

  const note = params.orderNote?.trim();
  if (note != null && note.length > 0) {
    lines.push(rule("-", L));
    for (const chunk of wrap(`! ${sanitize(note)}`, L.width)) {
      lines.push(BOLD_ON + chunk + BOLD_OFF);
    }
  }

  lines.push(KITCHEN_END);
  return lines.join("\n");
}

/// Чек подачи — бумага, которая выходит, когда повар на экране нажал
/// «готово» (9 дек 2026, как в iiko).
///
/// Станция с открытым экраном кухни не получает тикет на новый заказ: повар
/// читает его с экрана. Бумага нужна потом — тому, кто несёт тарелку: какой
/// заказ, куда, чей официант, что именно готово. Поэтому номер крупно, как
/// на кухонном тикете, и та же шапка (стол или вид заказа, время), а над
/// блюдами — «К ПОДАЧЕ» и кто приготовил.
export function buildServeTicket(params: {
  orderNumber: number;
  lang: TicketLang;
  tableLabel?: string;
  orderType?: TicketOrderType;
  /// Официант заказа. У доставки его нет — не печатается.
  waiterName?: string | null;
  /// Станции, которые это приготовили, — «Готово: Гриль».
  readyAt?: string[];
  items: KitchenLine[];
  paperWidth?: number | null;
}): string {
  const lang = params.lang;
  const L = layoutFor(params.paperWidth);
  const lines = kitchenHead(
    L,
    lang,
    params.orderNumber,
    params.tableLabel,
    params.orderType,
  );
  // Шапка кончается чертой; «К подаче» встаёт над ней, под номером, — это
  // первое, что отличает чек подачи от тикета на готовку.
  const ruleLine = lines.pop()!;
  lines.push(...tallLines(L, word("serve", lang)));
  const waiter = clean(params.waiterName);
  if (waiter)
    lines.push(...wrap(`${word("waiter", lang)}: ${waiter}`, L.width));
  const cooks = (params.readyAt ?? [])
    .map((n) => clean(n))
    .filter((n): n is string => !!n);
  if (cooks.length > 0) {
    lines.push(
      ...wrap(`${word("readyLabel", lang)}: ${cooks.join(", ")}`, L.width),
    );
  }
  lines.push(ruleLine);
  lines[0] = START + ALIGN_LEFT + lines[0];
  lines.push(...kitchenTable(L, lang, params.items));
  lines.push(KITCHEN_END);
  return lines.join("\n");
}

/// Чек курьеру — печатается на принтере чеков, как только заказ доставки
/// принят.
///
/// Не все курьеры пользуются приложением: многим бумага и есть заказ. Им
/// нужно две вещи, видные с вытянутой руки, — куда ехать и кому звонить, —
/// поэтому адрес и телефон самые крупные на листе. Ниже — что везти и
/// сколько взять с клиента.
export function buildCourierTicket(params: {
  orderNumber: number;
  lang: TicketLang;
  customerName?: string | null;
  customerPhone?: string | null;
  deliveryAddress?: string | null;
  items: { name: string; quantity: number; details?: string[] }[];
  orderNote?: string | null;
  total: string;
  /// The delivery price inside `total`; '0.00' or absent prints no line.
  deliveryFee?: string | null;
  /// What the courier hands the cafe at pickup (total less delivery);
  /// absent or null when the courier owes the cafe nothing.
  toRestaurant?: string | null;
  currency: string;
  /// Paid before it left (online, or settled at the till).
  paid: boolean;
  paymentMethod?: string | null;
  paperWidth?: number | null;
}): string {
  const lang = params.lang;
  const L = layoutFor(params.paperWidth);
  // SIZE_BIG doubles the width too: half as many letters fit on a line.
  const bigWidth = Math.floor(L.width / 2);
  const lines: string[] = [
    START +
      ALIGN_CENTER +
      SIZE_BIG +
      BOLD_ON +
      `${word("courier", lang)} #${publicOrderNumber(params.orderNumber)}` +
      BOLD_OFF +
      SIZE_NORMAL,
    // Крупно (Расул, 8 Dec 2026): курьер и кассир сверяют чек по времени.
    // «dd.MM.yyyy HH:mm» — 16 знаков, ровно влезает двойной шириной на 58 мм.
    SIZE_BIG + BOLD_ON + stamp() + BOLD_OFF + SIZE_NORMAL,
    ALIGN_LEFT + rule("=", L),
  ];

  const phone = params.customerPhone?.trim();
  if (phone) {
    lines.push(SIZE_BIG + BOLD_ON + sanitize(phone) + BOLD_OFF + SIZE_NORMAL);
  }
  const name = params.customerName?.trim();
  if (name) {
    for (const chunk of wrap(
      `${word("client", lang)}: ${sanitize(name)}`,
      L.width,
    )) {
      lines.push(SIZE_TALL + chunk + SIZE_NORMAL);
    }
  }
  const address = params.deliveryAddress?.trim();
  if (address) {
    lines.push("");
    for (const chunk of wrap(sanitize(address), bigWidth)) {
      lines.push(SIZE_BIG + BOLD_ON + chunk + BOLD_OFF + SIZE_NORMAL);
    }
  }
  const note = params.orderNote?.trim();
  if (note) {
    lines.push(rule("-", L));
    for (const chunk of wrap(`! ${sanitize(note)}`, L.width)) {
      lines.push(BOLD_ON + chunk + BOLD_OFF);
    }
  }

  lines.push(rule("=", L));
  for (const item of params.items) {
    for (const chunk of wrap(
      `${item.quantity} ${sanitize(item.name)}`,
      L.width,
    )) {
      lines.push(chunk);
    }
    for (const detail of item.details ?? []) {
      for (const chunk of wrap(sanitize(detail), L.width - 3))
        lines.push("   " + chunk);
    }
  }
  lines.push(rule("=", L));

  const fee = params.deliveryFee?.trim();
  if (fee && Number(fee) > 0) {
    lines.push(
      BOLD_ON +
        `${word("delivery", lang)}: ${fee} ${params.currency}` +
        BOLD_OFF,
    );
    lines.push(rule("-", L));
  }

  if (params.paid) {
    lines.push(
      ALIGN_CENTER +
        SIZE_TALL +
        BOLD_ON +
        word("alreadyPaid", lang) +
        BOLD_OFF +
        SIZE_NORMAL,
    );
  } else {
    const how =
      params.paymentMethod === "CASH"
        ? ` (${word("byCash", lang)})`
        : params.paymentMethod === "CARD"
          ? ` (${word("byCard", lang)})`
          : "";
    lines.push(
      ALIGN_CENTER + BOLD_ON + word("toCollect", lang) + how + BOLD_OFF,
    );
    lines.push(
      SIZE_BIG +
        BOLD_ON +
        `${params.total} ${params.currency}` +
        BOLD_OFF +
        SIZE_NORMAL,
    );
    // Smaller, under the guest's sum: the part the courier leaves at the
    // cafe — the order without the delivery, which the courier keeps.
    const owed = params.toRestaurant?.trim();
    if (owed) {
      lines.push(BOLD_ON + word("toRestaurant", lang) + BOLD_OFF);
      lines.push(
        SIZE_TALL +
          BOLD_ON +
          `${owed} ${params.currency}` +
          BOLD_OFF +
          SIZE_NORMAL,
      );
    }
  }
  lines.push(ALIGN_LEFT + FEED_AND_CUT);
  return lines.join("\n");
}

/// Tells a station to stop making something. Deliberately loud and short: a
/// cook glancing at the rail has to tell it apart from an order ticket at
/// once, or they will keep cooking.
export function buildCancelTicket(params: {
  stationName: string;
  orderNumber: number;
  tableLabel?: string;
  /// Hall, counter or courier — printed in the head when there is no table.
  orderType?: TicketOrderType;
  itemName: string;
  quantity: number;
  reason: string;
  lang: TicketLang;
  note?: string | null;
  /// The paper this printer takes, in mm. Absent or 80 is the 48-column
  /// roll every printer had before; 58 lays the ticket out on 32.
  paperWidth?: number | null;
}): string {
  const lang = params.lang;
  const L = layoutFor(params.paperWidth);
  // The order ticket's layout (8 Dec 2026), with a loud "** ОТМЕНА **" on
  // top and "НЕ ГОТОВИТЬ" under the dish, so it still tells itself apart
  // from an order on the rail at a glance.
  const lines = [
    START +
      ALIGN_LEFT +
      SIZE_BIG +
      BOLD_ON +
      word("cancel", lang) +
      BOLD_OFF +
      SIZE_NORMAL,
    ...kitchenHead(
      L,
      lang,
      params.orderNumber,
      params.tableLabel,
      params.orderType,
    ),
    ...kitchenDish(L, {
      name: params.itemName,
      quantity: params.quantity,
      note: params.note,
      details: [],
    }),
    ...wrap(`${word("reason", lang)}: ${sanitize(params.reason)}`, L.width),
    rule("=", L),
    ...tallLines(L, word("doNotMake", lang)),
    KITCHEN_END,
  ];
  return lines.join("\n");
}

/// Говорит станции, что заказ сняли целиком.
///
/// Тот же громкий стоп-тикет, что и для одной строки, только строк здесь
/// столько, сколько этой станции досталось из заказа: повар держит в руках
/// бумагу с заказом и должен найти на стоп-тикете те же блюда, а не одно
/// «заказ №12 отменён» без списка — у него на рельсе может висеть три
/// двенадцатых из разных смен.
export function buildOrderCancelTicket(params: {
  stationName: string;
  orderNumber: number;
  tableLabel?: string;
  orderType?: TicketOrderType;
  items: KitchenLine[];
  reason: string;
  lang: TicketLang;
  paperWidth?: number | null;
}): string {
  const lang = params.lang;
  const L = layoutFor(params.paperWidth);
  const lines = [
    START +
      ALIGN_LEFT +
      SIZE_BIG +
      BOLD_ON +
      word("cancel", lang) +
      BOLD_OFF +
      SIZE_NORMAL,
    ...tallLines(L, word("orderCancelled", lang)),
    ...kitchenHead(
      L,
      lang,
      params.orderNumber,
      params.tableLabel,
      params.orderType,
    ),
  ];
  lines.push(...kitchenTable(L, lang, params.items));
  lines.push(
    ...wrap(`${word("reason", lang)}: ${sanitize(params.reason)}`, L.width),
    rule("=", L),
    ...tallLines(L, word("doNotMake", lang)),
    KITCHEN_END,
  );
  return lines.join("\n");
}

/// One side of a changed line: what the cook had, or what they make now.
export interface AmendSide {
  name: string;
  quantity: number;
  /// Extras and combo picks, one per line («+ сыр», «Напиток: Кола»).
  details: string[];
  note?: string | null;
}

/// What differs between the two sides, in words a cook reads at a glance.
export function amendChanges(
  was: AmendSide,
  now: AmendSide,
  lang: TicketLang,
  portion?: { was?: string | null; now?: string | null },
): string[] {
  const out: string[] = [];
  if (was.quantity !== now.quantity)
    out.push(`${word("qtyChange", lang)}: ${was.quantity} -> ${now.quantity}`);
  const pw = portion?.was?.trim() || "";
  const pn = portion?.now?.trim() || "";
  if (pw !== pn)
    out.push(
      `${word("portionChange", lang)}: ${pw || word("none", lang)} -> ${pn || word("none", lang)}`,
    );
  const bare = (d: string) => d.replace(/^\+\s*/, "");
  for (const d of was.details.filter((x) => !now.details.includes(x)))
    out.push(`${word("removed", lang)}: ${bare(d)}`);
  for (const d of now.details.filter((x) => !was.details.includes(x)))
    out.push(`${word("added", lang)}: ${bare(d)}`);
  const nw = (was.note ?? "").trim();
  const nn = (now.note ?? "").trim();
  if (nw !== nn) {
    out.push(
      `${word("comment", lang)}: ${nw ? `«${nw}»` : word("none", lang)} -> ${nn ? `«${nn}»` : word("none", lang)}`,
    );
  }
  return out;
}

/// Tells a station that a line it already has has changed.
///
/// Lounge, 10 Dec 2026: «(было 2)» under the new line was not enough — the
/// cook could not tell what had changed. Now the ticket shows the line as it
/// WAS, in full, then as it is NOW, big — that is the one to make — and a
/// short list of what differs: quantity, portion, what was added or taken
/// off, the comment.
export function buildAmendTicket(params: {
  stationName: string;
  orderNumber: number;
  tableLabel?: string;
  orderType?: TicketOrderType;
  itemName: string;
  wasQuantity: number;
  nowQuantity: number;
  details: string[];
  lang: TicketLang;
  note?: string | null;
  /// The line as the cook had it. Absent: only the quantity is known.
  was?: AmendSide;
  /// Portion names before and after, for the «what changed» list.
  portion?: { was?: string | null; now?: string | null };
  /// The paper this printer takes, in mm. Absent or 80 is the 48-column
  /// roll every printer had before; 58 lays the ticket out on 32.
  paperWidth?: number | null;
}): string {
  const lang = params.lang;
  const L = layoutFor(params.paperWidth);
  const now: AmendSide = {
    name: params.itemName,
    quantity: params.nowQuantity,
    details: params.details,
    note: params.note,
  };
  const was: AmendSide = params.was ?? { ...now, quantity: params.wasQuantity };
  const lines = [
    START +
      ALIGN_LEFT +
      SIZE_BIG +
      BOLD_ON +
      word("changed", lang) +
      BOLD_OFF +
      SIZE_NORMAL,
    ...kitchenHead(
      L,
      lang,
      params.orderNumber,
      params.tableLabel,
      params.orderType,
    ),
    BOLD_ON + word("wasBlock", lang) + BOLD_OFF,
    ...kitchenDish(L, {
      name: was.name,
      quantity: was.quantity,
      details: was.details,
      note: was.note,
    }),
    rule("-", L),
    BOLD_ON + word("nowBlock", lang) + BOLD_OFF,
    ...calloutLines(L, {
      name: now.name,
      quantity: now.quantity,
      details: now.details,
      note: now.note,
    }),
  ];
  const changes = amendChanges(was, now, lang, params.portion);
  if (changes.length) {
    lines.push(rule("-", L), BOLD_ON + word("whatChanged", lang) + BOLD_OFF);
    for (const c of changes)
      for (const chunk of wrap(`* ${sanitize(c)}`, L.width)) lines.push(chunk);
  }
  lines.push(
    rule("=", L),
    ALIGN_CENTER + word("replaces", lang) + ALIGN_LEFT,
    KITCHEN_END,
  );
  return lines.join("\n");
}

/// The guests got up and sat somewhere else.
///
/// Paper cannot be recalled, so the ticket already on the rail names a table
/// nobody is sitting at — and the runner walks a plate to an empty seat. This
/// says where the food goes now, loudly and in one line, which is all a pass
/// can read while it is working.
export function buildMoveTicket(params: {
  stationName: string;
  orderNumber: number;
  fromLabel: string;
  toLabel: string;
  lang: TicketLang;
  /// The paper this printer takes, in mm. Absent or 80 is the 48-column
  /// roll every printer had before; 58 lays the ticket out on 32.
  paperWidth?: number | null;
}): string {
  const lang = params.lang;
  const L = layoutFor(params.paperWidth);
  return [
    START +
      ALIGN_CENTER +
      SIZE_BIG +
      BOLD_ON +
      word("moved", lang) +
      BOLD_OFF +
      SIZE_NORMAL,
    orderLine(params.orderNumber, lang),
    stamp(),
    ALIGN_LEFT + rule("=", L),
    word("takeTo", lang),
    SIZE_BIG + BOLD_ON + sanitize(params.toLabel) + BOLD_OFF + SIZE_NORMAL,
    rule("-", L),
    `(${word("from", lang)} ${sanitize(params.fromLabel)})`,
    rule("=", L),
    KITCHEN_END,
  ].join("\n");
}

/// What the test button prints: the paper this printer is set to, a ruler
/// exactly as wide as that paper, and both kinds of table at full width.
///
/// It is how a cafe finds out the setting is wrong. A 58 mm printer set to 80
/// prints the ruler and the frames broken over two lines; an 80 mm printer
/// set to 58 prints them ending two thirds of the way across.
/// Строка отчёта смены: название слева, сумма справа, встык по ширине ленты.
///
/// Без рамок: отчёт читают не глазами гостя, а карандашом старшего смены,
/// и колонка цифр у правого края складывается быстрее, чем таблица.
function reportRow(L: Layout, label: string, amount: string, bold = false): string {
  const room = Math.max(0, L.width - amount.length - 1);
  const text = sanitize(label);
  const left = text.length > room ? text.slice(0, room) : text;
  const line = left.padEnd(room) + " " + amount;
  return bold ? BOLD_ON + line + BOLD_OFF : line;
}

/// «1 блюдо», «2 блюда», «5 блюд» — русский считает иначе, чем английский,
/// и «2 блюд» в чеке владельца читается как опечатка. Одиннадцать–четырнадцать
/// идут с «блюд», хотя кончаются на единицу и двойку.
function dishWord(n: number, lang: TicketLang): string {
  if (lang !== "ru") return word("shiftDishesShort", lang);
  const tens = n % 100;
  if (tens >= 11 && tens <= 14) return word("shiftDishesShort", lang);
  const ones = n % 10;
  if (ones === 1) return word("shiftDishOne", lang);
  if (ones >= 2 && ones <= 4) return word("shiftDishFew", lang);
  return word("shiftDishesShort", lang);
}

/// Заголовок раздела: пустая строка, название жирным, черта.
function reportHead(L: Layout, title: string): string[] {
  return ["", BOLD_ON + title + BOLD_OFF, rule("-", L)];
}

/// Деньги на бумаге: всегда с двумя знаками и со знаком минус там, где он
/// есть, — «−20.00» в ящике значит, что деньги из него вынули.
const sum2 = (value: string | number): string => {
  const n = Number(value);
  return Number.isFinite(n) ? n.toFixed(2) : String(value);
};

export interface ShiftReportParams {
  branchName: string;
  lang: TicketLang;
  paperWidth?: number | null;
  openedAt: Date;
  closedAt: Date;
  /// Кто открыл смену и кто закрыл: часто один человек, тогда строка одна.
  openedBy?: string | null;
  closedBy?: string | null;
  bills: number;
  cancelledCount: number;
  cancelledTotal: string;
  /// Порции внутри отменённых заказов. Деньги за них уже в cancelledTotal —
  /// это число отвечает на другой вопрос: сколько еды пропало.
  cancelledItemsCount?: number;
  /// Блюда, снятые со счёта, который сам остался жить. Порциями, а не
  /// строками: «9 порций на 357» читается, «4 строки» — нет. Кухня могла их
  /// уже приготовить, и тогда за ними стоят продукты, которых на полке
  /// больше нет.
  voidedItemsCount?: number;
  voidedItemsTotal?: string;
  /// Блюда и напитки по меню, до скидок и обслуживания.
  dishes: string;
  /// Время столов — отдельной строкой: в бильярдной это половина выручки,
  /// и валить её в еду значит не знать, чем кафе заработало.
  tableTime: string;
  serviceCharges: string;
  discounts: string;
  /// Доставка, бронь и налог: печатаются только там, где их берут, но в
  /// сумме строк участвуют всегда — иначе бумага не сходится с выручкой.
  delivery: string;
  booking: string;
  tax: string;
  revenue: string;
  payments: { cash: string; card: string; other: string };
  /// Счета, закрытые в долг в эту смену: выручка есть, денег нет. Без этой
  /// строки оплаты не сходятся с выручкой, и кассир ищет несуществующую
  /// ошибку.
  onCredit: string;
  refunds: { cash: string; card: string; other: string };
  debtsRepaid: { cash: string; card: string };
  drawer: {
    opening: string;
    cashIn: string;
    expenses: string;
    advances: string;
    cashOut: string;
    transfersIn: string;
    transfersOut: string;
    expectedCash: string;
    countedCash: string;
    cashDifference: string;
    expectedCard: string;
    /// null — кассир не вводил итог терминала: разницы нет, а не ноль.
    countedCard: string | null;
    cardDifference: string | null;
  };
  note?: string | null;
}

/**
 * Отчёт о смене — бумага, которая выходит, когда смену закрыли.
 *
 * Расул, 16 дек 2026: «чтобы при закрытии смены тоже печатался чек. Сколько
 * было скидок, сколько взялось за сервис, сколько должно быть, сколько есть,
 * сколько отдали или внесли».
 *
 * Читают его стоя у кассы, поэтому порядок — от того, что продали, к тому,
 * что осталось в ящике: продажи, оплаты, ящик по шагам, терминал. Расхождение
 * названо словом — «недостача» или «излишек», — а не знаком: минус на ленте
 * легко прочесть как дефис.
 *
 * Внизу место для подписи: лист остаётся у старшего смены, и подпись делает
 * его документом, а не бумажкой.
 */
export function buildShiftReport(params: ShiftReportParams): string {
  const L = layoutFor(params.paperWidth);
  const lang = params.lang;
  const w = (key: Parameters<typeof word>[0]) => word(key, lang);

  const lines: string[] = [
    START + ALIGN_CENTER + SIZE_TALL + BOLD_ON + w("shiftReport") + BOLD_OFF + SIZE_NORMAL,
    ...wrap(sanitize(params.branchName), L.width),
    ALIGN_LEFT + rule("=", L),
    reportRow(L, w("shiftOpened"), `${clock(params.openedAt)} ${day(params.openedAt)}`),
    reportRow(L, w("shiftClosed"), `${clock(params.closedAt)} ${day(params.closedAt)}`),
  ];

  // Один человек открыл и закрыл — одна строка: так чаще всего и бывает.
  const opened = params.openedBy?.trim() || null;
  const closed = params.closedBy?.trim() || null;
  if (opened && closed && opened === closed) {
    lines.push(reportRow(L, w("shiftCashier"), opened));
  } else {
    if (opened) lines.push(reportRow(L, `${w("shiftCashier")} (${w("shiftOpened")})`, opened));
    if (closed) lines.push(reportRow(L, `${w("shiftCashier")} (${w("shiftClosed")})`, closed));
  }

  lines.push(
    ...reportHead(L, w("shiftSales")),
    reportRow(L, w("shiftBills"), String(params.bills)),
    reportRow(L, w("shiftAverage"), sum2(params.bills > 0 ? Number(params.revenue) / params.bills : 0)),
    reportRow(L, w("shiftDishes"), sum2(params.dishes)),
  );
  // Время столов печатается только там, где его продают: в обычном кафе
  // пустая строка «Время столов 0.00» — повод гадать, что это.
  if (Number(params.tableTime) !== 0) {
    lines.push(reportRow(L, w("shiftTableTime"), sum2(params.tableTime)));
  }
  if (Number(params.serviceCharges) !== 0) {
    lines.push(reportRow(L, w("service"), sum2(params.serviceCharges)));
  }
  if (Number(params.delivery) !== 0) {
    lines.push(reportRow(L, w("delivery"), sum2(params.delivery)));
  }
  if (Number(params.booking) !== 0) {
    lines.push(reportRow(L, w("booking"), sum2(params.booking)));
  }
  if (Number(params.tax) !== 0) {
    lines.push(reportRow(L, w("shiftTax"), sum2(params.tax)));
  }
  lines.push(
    reportRow(L, w("discount"), `-${sum2(params.discounts)}`),
    rule("-", L),
    reportRow(L, w("shiftRevenue"), sum2(params.revenue), true),
    ...reportHead(L, w("shiftPayments")),
    reportRow(L, w("shiftCash"), sum2(params.payments.cash)),
    reportRow(L, w("shiftCard"), sum2(params.payments.card)),
  );
  if (Number(params.payments.other) !== 0) {
    lines.push(reportRow(L, w("shiftOther"), sum2(params.payments.other)));
  }
  if (Number(params.onCredit) !== 0) {
    lines.push(reportRow(L, w("shiftOnCredit"), sum2(params.onCredit)));
  }
  const refunded =
    Number(params.refunds.cash) + Number(params.refunds.card) + Number(params.refunds.other);
  if (refunded !== 0) lines.push(reportRow(L, w("shiftRefunds"), `-${sum2(refunded)}`));
  const repaid = Number(params.debtsRepaid.cash) + Number(params.debtsRepaid.card);
  if (repaid !== 0) lines.push(reportRow(L, w("shiftDebtsRepaid"), sum2(repaid)));

  const d = params.drawer;
  lines.push(
    ...reportHead(L, w("shiftDrawer")),
    reportRow(L, w("shiftOpening"), sum2(d.opening)),
    reportRow(L, w("shiftCashTaken"), sum2(params.payments.cash)),
  );
  if (Number(params.refunds.cash) !== 0) {
    lines.push(reportRow(L, w("shiftRefunds"), `-${sum2(params.refunds.cash)}`));
  }
  // Погашенный наличными долг кладут в тот же ящик, и в «должно быть» он
  // входит: без своей строки шаги не складываются в итог, и кассир считает
  // бумагу неверной (16 дек 2026).
  if (Number(params.debtsRepaid.cash) !== 0) {
    lines.push(reportRow(L, w("shiftDebtsRepaid"), sum2(params.debtsRepaid.cash)));
  }
  if (Number(d.cashIn) !== 0) lines.push(reportRow(L, w("shiftCashIn"), sum2(d.cashIn)));
  if (Number(d.expenses) !== 0) lines.push(reportRow(L, w("shiftExpenses"), `-${sum2(d.expenses)}`));
  if (Number(d.advances) !== 0) lines.push(reportRow(L, w("shiftAdvances"), `-${sum2(d.advances)}`));
  if (Number(d.cashOut) !== 0) lines.push(reportRow(L, w("shiftCashOut"), `-${sum2(d.cashOut)}`));
  if (Number(d.transfersIn) !== 0) lines.push(reportRow(L, w("shiftTransfersIn"), sum2(d.transfersIn)));
  if (Number(d.transfersOut) !== 0) {
    lines.push(reportRow(L, w("shiftTransfersOut"), `-${sum2(d.transfersOut)}`));
  }
  lines.push(
    rule("-", L),
    reportRow(L, w("shiftExpected"), sum2(d.expectedCash), true),
    reportRow(L, w("shiftCounted"), sum2(d.countedCash), true),
    ...differenceLines(L, lang, d.cashDifference),
    ...reportHead(L, w("shiftTerminal")),
    reportRow(L, w("shiftExpected"), sum2(d.expectedCard)),
    reportRow(L, w("shiftCounted"), d.countedCard == null ? w("shiftNotCounted") : sum2(d.countedCard)),
    ...(d.countedCard == null ? [] : differenceLines(L, lang, d.cardDifference)),
  );

  // Отмены печатаются всегда, нулями тоже (Расул, 19 дек 2026). Пустая
  // строка — это не пустое место: «Отменено заказов 0» говорит, что смена
  // прошла чисто, а отсутствие строки от владельца, который её ищет,
  // неотличимо от кассы, которая отмены просто не считает.
  //
  // Заказы и блюда стоят порознь: заказ отменили — гость ушёл не поев;
  // блюдо сняли — счёт остался, а порция куда-то делась.
  // В отменённом заказе печатаются и порции: иначе чек отвечает на «сколько
  // еды пропало впустую» неправдой. Два отменённых заказа с пятью блюдами и
  // три блюда, снятые с живого счёта, — это восемь порций, за которыми стоят
  // настоящие продукты, а нижняя строка одна знает только о трёх (Расул, 19
  // дек 2026). Считать их ещё и внизу нельзя: сумма отменённого заказа уже
  // включает его блюда, и строки перестали бы складываться.
  //
  // На узкой ленте слово «блюд» не влезает — там остаются одни числа, как и
  // везде на 58 миллиметрах.
  const narrow = L.width === NARROW_ROLL_WIDTH;
  const dishes = Number(params.cancelledItemsCount ?? 0);
  const cancelledValue = narrow
    ? `${params.cancelledCount} / ${dishes} / ${sum2(params.cancelledTotal)}`
    : `${params.cancelledCount} / ${dishes} ${dishWord(dishes, lang)} / ${sum2(params.cancelledTotal)}`;

  lines.push(
    "",
    reportRow(L, w("shiftCancelled"), cancelledValue),
    reportRow(
      L,
      w("shiftVoidedItems"),
      `${Number(params.voidedItemsCount ?? 0)} / ${sum2(params.voidedItemsTotal ?? 0)}`,
    ),
  );

  const note = params.note?.trim();
  if (note) {
    lines.push("", BOLD_ON + w("shiftNote") + BOLD_OFF);
    for (const chunk of wrap(sanitize(note), L.width)) lines.push(chunk);
  }

  lines.push("", rule("-", L), `${w("shiftSignature")}:`, "", KITCHEN_END);
  return lines.join("\n");
}

/// Расхождение словом: «недостача» или «излишек», и жирным — ради этой
/// строки отчёт и печатают. Сошлось — так и написано, чтобы ноль не
/// пришлось искать глазами среди цифр.
function differenceLines(L: Layout, lang: TicketLang, value: string | null): string[] {
  if (value == null) return [];
  const n = Number(value);
  if (!Number.isFinite(n) || n === 0) {
    return [reportRow(L, word("shiftMatches", lang), sum2(0), true)];
  }
  const label = n < 0 ? word("shiftShort", lang) : word("shiftOver", lang);
  return [reportRow(L, label, sum2(Math.abs(n)), true)];
}

export function buildTestPage(params: {
  printerName: string;
  lang: TicketLang;
  paperWidth?: number | null;
}): string {
  const lang = params.lang;
  const L = layoutFor(params.paperWidth);
  const mm = L.width === NARROW_ROLL_WIDTH ? 58 : 80;
  const ruler = Array.from(
    { length: L.width },
    (_, i) => `${(i + 1) % 10}`,
  ).join("");
  const lines = [
    START +
      ALIGN_CENTER +
      SIZE_TALL +
      BOLD_ON +
      word("testPrint", lang) +
      BOLD_OFF +
      SIZE_NORMAL,
    BOLD_ON + sanitize(params.printerName) + BOLD_OFF,
    stamp(),
    `${word("paper", lang)}: ${mm} ${word("mm", lang)} - ${L.width} ${word("columns", lang)}`,
    ALIGN_LEFT + rule("=", L),
    ruler,
    LINE_SPACING_TIGHT + kitchenTop(L),
    framed([
      cell(word("item", lang), L.kitchenCols[0], "left"),
      cell(word("qty", lang), L.kitchenCols[1], "right"),
    ]),
    frameRule(L.kitchenCols, "└", "┴", "┘"),
    tableTop(L),
    framed(
      L.cols.map((w, i) =>
        cell(i === 0 ? "ABC" : "0.00", w, i === 0 ? "left" : "right"),
      ),
    ),
    frameRule(L.cols, "└", "┴", "┘") + LINE_SPACING_DEFAULT,
    // Russian and Turkmen on lines of their own: a Zywell prints a line with
    // both on its Cyrillic page, Turkmen marks dropped, and the test page is
    // where a cafe checks that the Turkmen letters come out.
    ...wrap("АБВГДЕЁЖЗ абвгдеёжз", L.width),
    ...wrap("äňöşüýžç ÄŇÖŞÜÝŽÇ", L.width),
    rule("=", L),
    ...wrap(word("testFits", lang), L.width),
    KITCHEN_END,
  ];
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Receipt
// ---------------------------------------------------------------------------

/// The guest's bill. Unlike a kitchen ticket this is a document a person
/// checks against what they ate, so it carries prices, any discount that was
/// applied, and a total that stands out from the lines above it.
/// Native ESC/POS QR (`GS ( k`, model 2). Every command byte and the whole URL
/// stay below 0x80 for a short ASCII link, so the sequence rides through
/// `encodeTicket` unchanged. `len` is the stored-data length + 3 (< 256 here).
function qrCommand(url: string, moduleSize = 6): string {
  const k = `${GS}(k`;
  const len = url.length + 3;
  const b = (n: number) => String.fromCharCode(n & 0xff);
  return (
    `${k}\x04\x00\x31\x41\x32\x00` + // model 2
    `${k}\x03\x00\x31\x43${b(moduleSize)}` + // module size
    `${k}\x03\x00\x31\x45\x31` + // error correction: M
    `${k}${b(len)}${b(len >> 8)}\x31\x50\x30${url}` + // store the URL
    `${k}\x03\x00\x31\x51\x30` // print
  );
}

export interface ReceiptParams {
  branchName: string;
  orderNumber: number;
  lang: TicketLang;
  tableLabel?: string;
  items: {
    name: string;
    quantity: number;
    unitPrice: string;
    totalPrice: string;
    details: string[];
    /// What the offers on this order took off THIS dish, under the name each
    /// offer had when it applied. A guest who can see "-2.00" under the kebab
    /// can tie the discount at the bottom of the paper to the food above it;
    /// before, they were two unconnected figures on one receipt.
    ///
    /// The dish's own money column stays gross, so it still adds up to the
    /// subtotal printed below it.
    discounts?: { label: string; amount: string }[];
  }[];
  /// Set on a delivery order; printed under the header so the courier has it.
  deliveryAddress?: string | null;
  /// The number the courier calls when they are at the door. Printed with the
  /// address, on a delivery bill only.
  customerPhone?: string | null;
  deliveryFee?: string;

  /// What the table was booked for. Printed beside the service charge, on
  /// top of the food like the delivery fee.
  bookingFee?: string;
  subtotal: string;
  discountTotal: string;
  /// What the discount was for, as the order's ledger recorded it. Each one
  /// gets its own named line; anything the ledger does not explain stays on a
  /// plain "discount" line so the paper still adds up. See bill-discounts.ts.
  promotions?: AppliedPromotion[];
  serviceCharge: string;
  serviceChargePercent: number;

  /// Услуги филиала на этой бумаге: VIP-комната, пробковый сбор, «Персонал —
  /// минус 20%». Каждая своей строкой, по той же причине, по какой её имеет
  /// плата за сервис: гость не должен выводить, за что с него взяли, из
  /// разницы между итогом и едой. Подпись приходит уже готовой — название
  /// услуги на языке этого принтера и ставка, если она процентная.
  services?: { label: string; amount: string; isDiscount?: boolean }[];
  total: string;
  currency: string;
  /// The waiter who served the order. A delivery has none — what the order
  /// carries there is whoever keyed it in, and printing that as the waiter
  /// names somebody who never saw the guest — so the caller leaves it out.
  waiterName?: string | null;
  /// Whoever printed the bill. Named on every kind of order, including a
  /// delivery, where it is the only staff name a guest gets.
  cashierName?: string | null;
  /// A URL to print as a QR at the foot of the bill — the diner scans it to
  /// add the order to their app account (cashback). Omit for no QR.
  qrUrl?: string;
  /// How this branch has dressed its bill. Absent means the receipt this
  /// code printed before any of it existed.
  design?: ReceiptDesign;
  /// The paper this printer takes, in mm. Absent or 80 is the 48-column
  /// roll every printer had before; 58 lays the ticket out on 32.
  paperWidth?: number | null;
}

/// The bill, and beside every line the block it came from.
///
/// The tags exist for the design screen: a manager taps a line of the
/// preview and the console needs to know which block that was.
export function composeReceipt(params: ReceiptParams): {
  ticket: string;
  elements: (ReceiptElement | null)[];
} {
  const lang = params.lang;
  const design = params.design;
  const L = layoutFor(params.paperWidth);
  const COLS = L.cols;
  const sheet = new Sheet();

  // A guest with a question about the bill has a name to ask for, and a
  // manager holding a kept receipt can tell who was on it. Either line is
  // dropped when there is no name: `Waiter:` with nothing after it reads as a
  // fault, and staff accounts are allowed to have no display name.
  const staff: string[] = [];
  const waiter = clean(params.waiterName);
  const cashier = clean(params.cashierName);
  if (waiter) staff.push(`${word("waiter", lang)}: ${waiter}`);
  if (cashier) staff.push(`${word("cashier", lang)}: ${cashier}`);

  header(
    sheet,
    params.branchName,
    params.orderNumber,
    lang,
    params.tableLabel,
    design,
    staff,
    L,
  );

  if (params.deliveryAddress || params.customerPhone) {
    sheet.add(null, BOLD_ON + word("deliveryTo", lang) + BOLD_OFF);
    // Wrapped to the roll rather than truncated — half an address is worse
    // than no address.
    if (params.deliveryAddress)
      sheet.add(null, ...wrap(sanitize(params.deliveryAddress), L.width));
    if (params.customerPhone) {
      sheet.add(
        null,
        BOLD_ON +
          `${word("phone", lang)}: ${sanitize(params.customerPhone)}` +
          BOLD_OFF,
      );
    }
    sheet.add(null, rule("-", L));
  }

  // Счёт за одно время игры блюд не содержит: таблицу для них не рисуем.
  const hasItems = params.items.length > 0;
  sheet.add(
    null,
    LINE_SPACING_TIGHT + (hasItems ? tableTop(L) : summaryTop(L)),
  );
  if (hasItems)
    sheet.add(
      "tableHeader",
      dress(
        styleOf(design, "tableHeader"),
        framed(
          L.priced
            ? [
                cell(word("item", lang), COLS[0], "left"),
                cell(word("qty", lang), COLS[1], "right"),
                cell(word("price", lang), COLS[2], "right"),
                cell(word("lineTotal", lang), COLS[3], "right"),
              ]
            : [
                cell(word("itemShort", lang), COLS[0], "left"),
                cell(word("qty", lang), COLS[1], "right"),
                cell(word("lineTotal", lang), COLS[2], "right"),
              ],
        ),
      ),
    );
  if (hasItems) sheet.add(null, tableDivider(L));

  const itemStyle = styleOf(design, "items");
  params.items.forEach((item, index) => {
    if (index > 0) sheet.add(null, tableDivider(L));
    for (const row of itemRows(
      L,
      item.name,
      `${item.quantity}`,
      item.unitPrice,
      item.totalPrice,
    )) {
      sheet.add("items", dress(itemStyle, row));
    }
    for (const detail of item.details) {
      for (const row of detailRows(L, detail))
        sheet.add("items", dress(itemStyle, row));
    }
    for (const off of item.discounts ?? []) {
      for (const row of discountRows(L, off.label, `-${off.amount}`)) {
        sheet.add("items", dress(itemStyle, row));
      }
    }
  });

  // Each of these is a figure a guest checks on its own, so each gets its own
  // row of the table rather than sharing one open cell with the rest.
  const summary: [string, string][] = hasItems
    ? [[word("subtotal", lang), params.subtotal]]
    : [];
  for (const line of discountLines({
    discountTotal: params.discountTotal,
    // The ledger holds every language the promotion had; the roll prints one.
    // Chosen here rather than inside the rule, because this is the only place
    // that knows which language this printer is set to.
    promotions: (params.promotions ?? []).map((p) => ({
      ...p,
      nameSnapshot: named(p, lang),
    })),
    plainLabel: word("discount", lang),
  })) {
    summary.push([line.label, `-${line.amount}`]);
  }
  // Charged on top of what was ordered, so it is named and shown as its own
  // line — a guest should never have to work out why the total is bigger than
  // the food.
  if (Number(params.serviceCharge) > 0) {
    summary.push([
      `${word("service", lang)} ${params.serviceChargePercent}%`,
      params.serviceCharge,
    ]);
  }
  if (Number(params.deliveryFee ?? 0) > 0) {
    summary.push([word("delivery", lang), params.deliveryFee!]);
  }
  if (Number(params.bookingFee ?? 0) > 0) {
    summary.push([word("booking", lang), params.bookingFee!]);
  }
  // После платы за сервис и поездки: это тоже «сверх еды», и читается оно
  // в том же месте. Скидочная — со знаком минус, как строка акции выше.
  for (const service of params.services ?? []) {
    if (Number(service.amount) <= 0) continue;
    summary.push([
      service.label,
      service.isDiscount ? `-${service.amount}` : service.amount,
    ]);
  }

  if (hasItems) sheet.add(null, tableMergeRule(L));
  const summaryStyle = styleOf(design, "summary");
  summary.forEach(([label, amount], index) => {
    if (index > 0) sheet.add(null, summaryRule(L));
    for (const row of summaryRow(L, label, amount)) {
      sheet.add("summary", dress(summaryStyle, row));
    }
  });

  if (hasItems || summary.length > 0) sheet.add(null, summaryRule(L));
  // The total stays inside the frame, so its size is the frame's to decide
  // and only its weight is the branch's. Which is the one a manager wants:
  // a bold total reads as shouting on a small bill.
  const totalStyle = styleOf(design, "total");
  for (const row of summaryRow(
    L,
    word("total", lang),
    `${params.total} ${params.currency}`,
  )) {
    sheet.add("total", dress(totalStyle, row));
  }
  sheet.add(null, tableBottom(L) + LINE_SPACING_DEFAULT);

  // The branch's own words again, for a branch that put them down here —
  // under the figures, above the QR and the sign-off. The order matches the
  // order the console lists them in, so what a manager reads on the screen
  // top to bottom is what comes off the roll top to bottom.
  branchWords(sheet, design, "bottom", L);

  // A branch that has turned the QR off gets no QR even when the caller has
  // a URL to print — the setting is the branch's answer, not the caller's.
  if (params.qrUrl && (design?.showQr ?? true)) {
    sheet.add(null, "");
    sheet.add(null, ALIGN_CENTER + qrCommand(params.qrUrl));
    sheet.add(
      "qrCaption",
      dress(styleOf(design, "qrCaption"), "Skanla we bonus topla"),
    );
    sheet.add(null, ALIGN_LEFT);
  }

  // The branch's own sign-off replaces the built-in thank-you rather than
  // joining it: two closing lines read as a mistake.
  const closing = clean(design?.footer);
  const footerStyle = styleOf(design, "footer");
  const chunks = closing
    ? wrap(closing, widthFor(footerStyle, L))
    : [word("thanks", lang)];
  chunks.forEach((chunk, index) => {
    // The align command rides on the first line of the sign-off. Pushed as
    // its own entry it becomes a blank line on the paper, which is how the
    // first draft printed an extra gap above every footer.
    sheet.add(
      "footer",
      dress(footerStyle, chunk, index === 0 ? ALIGN_CENTER : "") +
        (index === chunks.length - 1 ? ALIGN_LEFT : ""),
    );
  });
  sheet.add(null, FEED_AND_CUT);

  return { ticket: sheet.lines.join("\n"), elements: sheet.elements };
}

export const buildReceipt = (params: ReceiptParams): string =>
  composeReceipt(params).ticket;

// ---------------------------------------------------------------------------
// Preview
// ---------------------------------------------------------------------------

/// One line of the bill as the paper will carry it.
export interface PreviewLine {
  text: string;
  size: "NORMAL" | "TALL" | "BIG";
  bold: boolean;
  align: "left" | "center";
  /// A QR block, which has no text to show — the console draws a placeholder.
  qr?: boolean;
  /// Which block of the bill this line belongs to, or null for structure —
  /// the frame, the rules, the cut. Structure is not styleable, so the
  /// console shows those lines but does not let anyone tap them.
  element?: ReceiptElement | null;
}

/// What a built ticket looks like once the printer has read it.
///
/// Deliberately a reader of the real output rather than a second layout: a
/// preview that renders the bill its own way is a preview that lies the
/// moment either side is touched. This walks the very string that goes down
/// the socket, keeps the styling the printer would apply, and drops the
/// bytes it would swallow.
export function renderPreview(
  ticket: string,
  elements?: (ReceiptElement | null)[],
): PreviewLine[] {
  const out: PreviewLine[] = [];
  let bold = false;
  let align: "left" | "center" = "left";
  let size: PreviewLine["size"] = "NORMAL";

  const rows = ticket.split("\n");
  for (let row = 0; row < rows.length; row++) {
    const raw = rows[row];
    const element = elements?.[row] ?? null;
    let text = "";
    let qr = false;
    // The builder wraps a line in its styling and resets at the end —
    // `BOLD_ON + text + BOLD_OFF` — so reading the state after the line is
    // read is reading the reset. What the paper shows is the state while
    // the characters were going down, so that is what is captured.
    let lineBold: boolean | null = null;
    let lineSize: PreviewLine["size"] | null = null;
    let lineAlign: "left" | "center" | null = null;

    for (let i = 0; i < raw.length; i++) {
      const ch = raw[i];

      if (ch === ESC) {
        const cmd = raw[i + 1];
        if (cmd === "E") {
          bold = raw[i + 2] === "1";
          i += 2;
          continue;
        }
        if (cmd === "a") {
          align = raw[i + 2] === "1" ? "center" : "left";
          i += 2;
          continue;
        }
        if (cmd === "t" || cmd === "3" || cmd === "M") {
          i += 2;
          continue;
        }
        if (cmd === "d") {
          i += 2;
          continue;
        }
        if (cmd === "@" || cmd === "2" || cmd === "m") {
          i += 1;
          continue;
        }
        i += 1;
        continue;
      }

      if (ch === FS) {
        i += 1;
        continue;
      }

      if (ch === GS) {
        if (raw[i + 1] === "!") {
          const n = raw.charCodeAt(i + 2);
          size = n === 0x11 ? "BIG" : n === 0x01 ? "TALL" : "NORMAL";
          i += 2;
          continue;
        }
        // `GS ( k` — the QR block. Its payload is binary and several
        // commands long, so the whole line is reported as a QR and nothing
        // of it is printed as text.
        if (raw[i + 1] === "(") {
          qr = true;
          text = "";
          i = raw.length;
          continue;
        }
        i += 1;
        continue;
      }

      if (lineBold === null) {
        lineBold = bold;
        lineSize = size;
        lineAlign = align;
      }
      text += ch;
    }

    if (qr) {
      out.push({
        text: "",
        size: "NORMAL",
        bold: false,
        align: "center",
        qr: true,
        element,
      });
      continue;
    }

    // Centring is the printer's job, not the builder's, so the preview has
    // to do it too — otherwise every centred line shows up hard left.
    const shown = lineAlign ?? align;
    const trimmed = shown === "center" ? text.trim() : text;
    out.push({
      text: trimmed,
      size: lineSize ?? size,
      bold: lineBold ?? bold,
      align: shown,
      element,
    });
  }

  while (
    out.length > 0 &&
    out[out.length - 1].text === "" &&
    !out[out.length - 1].qr
  ) {
    out.pop();
  }
  return out;
}

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------

/// What the printer says about itself.
///
/// `statusKnown` is the honest part: a printer that accepts a connection but
/// answers no status query leaves every flag below meaningless, and pretending
/// otherwise would report "paper fine" for a printer that cannot say.
export interface PrinterStatus {
  reachable: boolean;
  statusKnown: boolean;
  online: boolean;
  coverOpen: boolean;
  paperOut: boolean;
  /// The near-end sensor: the roll is running low but still printing.
  paperLow: boolean;
  cutterError: boolean;
  error?: string;
}

/// `DLE EOT n` — real-time status. The printer answers each with one byte on
/// the same connection, which is why a print can be checked at all.
const STATUS_QUERIES = [1, 2, 3, 4] as const;
const bit = (byte: number, n: number) => (byte & (1 << n)) !== 0;

/// Decodes the four reply bytes. Bits 0, 1, 4 and 7 are fixed in every reply;
/// the rest are the machine's actual condition.
export function decodeStatus(
  bytes: number[],
): Omit<PrinterStatus, "reachable" | "error"> {
  if (bytes.length < 4) {
    return {
      statusKnown: false,
      online: true,
      coverOpen: false,
      paperOut: false,
      paperLow: false,
      cutterError: false,
    };
  }
  const [printer, offline, error, paper] = bytes;
  return {
    statusKnown: true,
    online: !bit(printer, 3),
    coverOpen: bit(offline, 2),
    // Both sensor bits go up together when the roll runs out.
    paperOut: (bit(paper, 5) && bit(paper, 6)) || bit(offline, 5),
    paperLow: bit(paper, 2) && bit(paper, 3),
    cutterError: bit(error, 3),
  };
}

const UNKNOWN = decodeStatus([]);

/// Asks the printer how it is. Never throws: an unreachable printer is an
/// answer, not an exception.
export function probeStatus(
  ip: string,
  port: number,
  timeoutMs = 3000,
): Promise<PrinterStatus> {
  return new Promise((resolve) => {
    const socket = new Socket();
    const bytes: number[] = [];
    let connected = false;
    let settled = false;
    const finish = (status: PrinterStatus) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(status);
    };

    socket.setTimeout(timeoutMs);
    // A printer that opened the connection is reachable even if it answers no
    // status query — plenty do not support them, and the timeout is the only
    // way to find that out. Only a refused connection means unreachable.
    socket.on("timeout", () =>
      finish({ reachable: connected, ...decodeStatus(bytes) }),
    );
    socket.on("error", (err) =>
      finish({ reachable: false, ...UNKNOWN, error: err.message }),
    );
    socket.on("data", (chunk) => {
      for (const byte of chunk) bytes.push(byte);
      if (bytes.length >= STATUS_QUERIES.length) {
        finish({ reachable: true, ...decodeStatus(bytes) });
      }
    });
    socket.connect(port, ip, () => {
      connected = true;
      for (const query of STATUS_QUERIES) {
        socket.write(Buffer.from([0x10, 0x04, query]));
      }
    });
  });
}

/// A one-line reason a ticket cannot come out right now, or null when nothing
/// stands in the way. Used to keep an order out of SENT_TO_KITCHEN when the
/// paper it claims to be on does not exist.
export function blockingFault(status: PrinterStatus): string | null {
  if (!status.reachable) return status.error ?? "unreachable";
  if (!status.statusKnown) return null;
  // An open cover also reads as no paper, so name the cause, not the symptom.
  if (status.coverOpen) return "cover open";
  if (status.paperOut) return "out of paper";
  if (!status.online) return "offline";
  return null;
}

// ---------------------------------------------------------------------------
// Transport
// ---------------------------------------------------------------------------

/// Best-effort raw TCP send — a printer being offline should never block
/// the kitchen from cooking. Callers log/inspect the result but never throw.
/// Sends a ticket, text or raw bytes.
///
/// A Buffer goes out untouched: a raster logo is binary, and running it
/// through the CP866 table would turn every byte above 0x7f into a question
/// mark — a page of noise instead of a picture.
export function sendTicket(
  ip: string,
  port: number,
  ticket: string | Buffer,
  timeoutMs = 3000,
  model?: PrinterModel | string | null,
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
    socket.on("timeout", () => finish({ success: false, error: "timeout" }));
    socket.on("error", (err) => {
      logger.warn(`Print to ${ip}:${port} failed: ${err.message}`);
      finish({ success: false, error: err.message });
    });
    socket.connect(port, ip, () => {
      const payload = Buffer.isBuffer(ticket)
        ? ticket
        : encodeTicket(ticket, model);
      socket.write(payload, (err) => {
        if (err) finish({ success: false, error: err.message });
        else finish({ success: true });
      });
    });
  });
}

import { courierDue, orderFeeToCafe } from '../orders/courier-due';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service';
import {
  OrderEventsService,
  changedItem,
} from '../realtime/order-events.service';
import { RequestContext } from '../../common/types/request-context';
import { KitchenScreensService } from '../realtime/kitchen-screens.service';
import { appliesTo } from '../stock/recipe-order-types';
import { detached } from '../../common/detached';
import { CreateStationDto } from './dto/create-station.dto';
import { UpdateStationDto } from './dto/update-station.dto';
import { KitchenOrderQueryDto } from './dto/kitchen-order-query.dto';
import { KitchenQueueQueryDto } from './dto/kitchen-queue-query.dto';
import { KitchenDoneQueryDto } from './dto/kitchen-done-query.dto';
import { RejectItemDto } from './dto/reject-item.dto';
import {
  KitchenLine,
  PrinterStatus,
  TicketLang,
  TicketName,
  isTicketLang,
  named,
  blockingFault,
  buildAmendTicket,
  buildMoveTicket,
  buildCancelTicket,
  buildOrderCancelTicket,
  buildTestPage,
  buildTicket,
  buildCourierTicket,
  buildServeTicket,
  probeStatus,
  sendTicket,
} from './escpos-printer';
import type { TicketOrderType } from './escpos-printer';
import { ticketOrderTypeWord } from './escpos-printer';
import { addressWithRegion } from '../orders/delivery-region';

/// Where a moved order was or is going: a table by name, or a kind of order.
export type MovePlace = string | { orderType: TicketOrderType };

function placeLabel(place: MovePlace, lang: TicketLang): string {
  return typeof place === 'string' ? place : ticketOrderTypeWord(place.orderType, lang);
}
import { courierTarget } from '../settings/receipt-printer-target';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type OrderWithItems = {
  id: string;
  orderNumber: number;
  tableId: string | null;
  branchId: string;
  orderType?: TicketOrderType;
  items: {
    id: string;
    itemType: string;
    /// Whose extra stations (card #176) the line also prints at.
    dishId?: string | null;
    nameSnapshot: string;
    variantName?: string | null;
    variantNameRu?: string | null;
    variantNameTm?: string | null;
    quantity: number;
    note: string | null;
    kitchenStationId: string | null;
    extras: { nameSnapshot: string }[];
    comboSlots: { nameSnapshot: string; options: { nameSnapshot: string }[] }[];
  }[];
};

/// What printTicketsFor needs off an order item — narrower than the Prisma
/// row so callers can pass a trimmed query.
export interface TicketItem {
  id: string;
  /// Which dish this line is. Null for a combo, and for a dish deleted from
  /// the menu since it was sold.
  dishId: string | null;
  /// The station stamped on the line when it was taken. Null when the order
  /// was not written on this box — the remote builds a website order and
  /// does not stamp it — in which case the dish's own station decides.
  kitchenStationId: string | null;
  nameSnapshot: string;
  nameRuSnapshot?: string | null;
  nameTmSnapshot?: string | null;
  /// Which portion was sold, snapshotted on the line in all three languages.
  /// A cook handed "Pizza" with no size has to leave the pass and ask.
  variantName?: string | null;
  variantNameRu?: string | null;
  variantNameTm?: string | null;
  quantity: number;
  note: string | null;
  extras: TicketName[];
  comboSlots: TicketComboSlot[];
}

/// One slot of a combo as it was ordered. The chosen option keeps its dishId,
/// which is how a combo finds a station: it has none of its own, but every
/// dish inside it does.
export interface TicketComboSlot extends TicketName {
  /// A chosen option carries its own extras: "no sugar" on the drink inside a
  /// combo matters to the bar exactly as much as it would on a loose one.
  options: (TicketName & { dishId?: string | null; extras?: TicketName[] })[];
}

/// A line whose names [KitchenService.fillMissingNames] may complete.
type NameSlot = { nameSnapshot: string; nameRuSnapshot?: string | null; nameTmSnapshot?: string | null };
export type NamedLine = NameSlot & {
  dishId?: string | null;
  comboId?: string | null;
  extras?: (NameSlot & { extraId?: string | null })[];
  comboSlots?: (NameSlot & {
    comboSlotId?: string | null;
    options?: (NameSlot & { dishId?: string | null; extras?: (NameSlot & { extraId?: string | null })[] })[];
  })[];
};

/// A dish's name with the portion it was sold in, both in the printer's own
/// language. Parentheses rather than a dash or a dot: a thermal printer's
/// code page is not guaranteed to carry anything prettier, and an
/// unprintable byte is worse than a plain bracket.
function withPortion(
  name: string,
  item: {
    variantName?: string | null;
    variantNameRu?: string | null;
    variantNameTm?: string | null;
  },
  lang: TicketLang,
) {
  const portion = named(
    {
      nameSnapshot: item.variantName ?? '',
      nameRuSnapshot: item.variantNameRu,
      nameTmSnapshot: item.variantNameTm,
    },
    lang,
  );
  return portion ? `${name} (${portion})` : name;
}

/// Just the portion's name in the printer's language, or '' without one.
function withPortionName(
  item: { variantName?: string | null; variantNameRu?: string | null; variantNameTm?: string | null },
  lang: TicketLang,
): string {
  return named({ nameSnapshot: item.variantName ?? '', nameRuSnapshot: item.variantNameRu, nameTmSnapshot: item.variantNameTm }, lang);
}

/// What one station is being asked to make: an order item narrowed to the part
/// that belongs here. A combo spanning the bar and the grill produces one of
/// these for each, carrying only that station's slots.
interface StationJob {
  item: TicketItem;
  slots: TicketComboSlot[];
  /// This station has the line only as one of its dish's extra stations
  /// (card #176): it gets the paper, and its screen shows the line for
  /// reading. The main station says when it is ready.
  shared?: boolean;
  /// Эту строку станция получила как стол раздачи (printsAll), а не как
  /// место, где её готовят. Раздача может отметить такую строку готовой,
  /// если у станции, которая её готовит, экрана нет — иначе «готово» на
  /// кухне с бумажными станциями сказать было бы некому.
  pass?: boolean;
}

/// Станция, как её видят правила печати и экрана.
type StationMode = { id: string; ticketMode: string };

/// Сколько ждать после «готово», прежде чем печатать чек подачи. Повар,
/// нажавший «всё готово» на тикете из пяти блюд, шлёт пять запросов подряд —
/// это один чек, а не пять.
function serveSlipDelayMs(): number {
  return Number(process.env.KITCHEN_SERVE_SLIP_DELAY_MS ?? 2_000);
}

/// A line as it stands after a change, for the amendment slip.
interface AmendedLine {
  quantity: number;
  nameSnapshot: string;
  nameRuSnapshot?: string | null;
  nameTmSnapshot?: string | null;
  /// Порция после правки. Её можно поменять на той же строке, и повару
  /// нужна именно новая: бумага у него на руках, и на ней старая.
  variantName?: string | null;
  variantNameRu?: string | null;
  variantNameTm?: string | null;
  note: string | null;
  extras: NameSlot[];
  comboSlots: (NameSlot & { options: NameSlot[] })[];
}

/// A changed line's extras and combo picks as the amend ticket lists them.
function amendDetails(line: Pick<AmendedLine, 'extras' | 'comboSlots'>, lang: TicketLang): string[] {
  return [
    ...line.extras.map((e) => `+ ${named(e, lang)}`),
    ...line.comboSlots.flatMap((s) => s.options.map((o) => `${named(s, lang)}: ${named(o, lang)}`)),
  ];
}

/// Как часто очередь бумаги стучится в принтер. PAPER_RETRY_MS — для тестов.
function paperRetryMs(): number {
  return Number(process.env.PAPER_RETRY_MS ?? 20_000);
}

/// Сколько тикет ждёт принтера, прежде чем снять его: 6 часов — смена.
function paperQueueMaxMs(): number {
  return Number(process.env.PAPER_QUEUE_MAX_MS ?? 6 * 3_600_000);
}

/// The longest of several estimates, ignoring the ones nobody made.
///
/// Null when nothing was timed — which is not zero, and every screen above
/// has to keep telling those apart.
function longestOf(values: (number | null | undefined)[]): number | null {
  const timed = values.filter((v): v is number => typeof v === 'number');
  return timed.length ? Math.max(...timed) : null;
}

/// How long one order line takes.
///
/// A combo is the slowest thing in it, not the sum of its parts: the slots go
/// to the pass together. A plain dish is its own estimate.
function linePrepMinutes(item: {
  itemType: string;
  dish?: { prepMinutes: number | null } | null;
  comboSlots?: { options: { dish?: { prepMinutes: number | null } | null }[] }[];
}): number | null {
  if (item.itemType === 'COMBO') {
    return longestOf(
      (item.comboSlots ?? []).flatMap((slot) =>
        slot.options.map((option) => option.dish?.prepMinutes ?? null),
      ),
    );
  }
  return item.dish?.prepMinutes ?? null;
}

/// Everything a ticket needs, whether it is on the pass or already carried
/// away: the accepted lines, their combo halves, and where the table is.
///
/// A line the guest added to an open order has no `lockedAt` until a waiter
/// takes it, and the kitchen should not start on something nobody has agreed
/// to yet.
const KITCHEN_TICKET_INCLUDE = {
  items: {
    // Typed wide on purpose: the screen that asks for cancellations swaps
    // this filter for one that also lets recently cancelled lines through
    // ([withCancelledSince]), and the rows it gets back are the same shape.
    where: {
      lockedAt: { not: null },
      cancelledAt: null,
      kitchenStatus: { not: 'CANCELLED' },
    } as Prisma.OrderItemWhereInput,
    include: {
      extras: true,
      comboSlots: {
        include: {
          options: {
            include: { extras: true, dish: { select: { prepMinutes: true } } },
          },
        },
      },
      dish: { select: { prepMinutes: true } },
    },
    orderBy: [
      { sortOrder: 'asc' as const },
      { createdAt: 'asc' as const },
      { id: 'asc' as const },
    ],
  },
  table: { select: { name: true, hall: { select: { name: true } } } },
} satisfies Prisma.OrderInclude;

type KitchenTicketOrder = Prisma.OrderGetPayload<{
  include: typeof KITCHEN_TICKET_INCLUDE;
}>;

/// The ticket include for a screen that wants to see cancellations: the
/// accepted lines as before, plus the ones cancelled since `since`, so a
/// cook sees the dish struck out instead of watching it vanish.
function withCancelledSince(since: Date): typeof KITCHEN_TICKET_INCLUDE {
  return {
    ...KITCHEN_TICKET_INCLUDE,
    items: {
      ...KITCHEN_TICKET_INCLUDE.items,
      where: {
        lockedAt: { not: null },
        OR: [
          { cancelledAt: null, kitchenStatus: { not: 'CANCELLED' } },
          { cancelledAt: { gte: since } },
        ],
      },
    },
  };
}

/// Тикет отменённого заказа — все строки, которые кухня держала.
///
/// У отменённого заказа кухонный статус строк уже CANCELLED: его ставит
/// [KitchenService.stopItemsForCancelledOrder], иначе блюдо навсегда осталось
/// бы «готовится». Обычный фильтр раздачи такие строки отбрасывает, и экран,
/// который просит отмены, получил бы тикет без блюд — повар не увидел бы, что
/// именно снимать со огня. Окно показа держит сам заказ (его `cancelledAt`),
/// так что здесь берутся все принятые строки без разбора статуса.
function everyLockedLine(): typeof KITCHEN_TICKET_INCLUDE {
  return {
    ...KITCHEN_TICKET_INCLUDE,
    items: {
      ...KITCHEN_TICKET_INCLUDE.items,
      where: { lockedAt: { not: null } } as Prisma.OrderItemWhereInput,
    },
  };
}

@Injectable()
export class KitchenService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(KitchenService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly events: OrderEventsService,
    // Какие станции сейчас на живом экране. Необязателен, чтобы сервис
    // собирался и без сокетов (юнит-тесты): тогда экранов нет, всё как было.
    @Optional() private readonly screens?: KitchenScreensService,
  ) {}

  onModuleInit(): void {
    // Экран станции пропал — то, что он так и не взял в работу, уходит на
    // бумагу, чтобы заказ не потерялся.
    this.screens?.onLost((stationId) =>
      detached(this.logger, `paper for held lines of ${stationId}`, this.printHeldFor(stationId)),
    );
  }

  onModuleDestroy(): void {
    for (const entry of this.serveSlipQueue.values()) clearTimeout(entry.timer);
    this.serveSlipQueue.clear();
    if (this.paperTimer) clearTimeout(this.paperTimer);
    this.paperTimer = null;
    this.paperQueue.length = 0;
  }

  // ---------------------------------------------------------------------
  // Очередь бумаги (Lounge, 10 Dec 2026)
  // ---------------------------------------------------------------------

  /// Стоп-тикеты, изменения, пересадки и чеки подачи, которые не вышли.
  ///
  /// Они печатались один раз: принтер не ответил — бумаги нет, и никто об
  /// этом не узнаёт. Когда в Lounge легла сеть, кухня так и не получила их и
  /// после того, как сеть вернулась. Теперь такой тикет ждёт здесь и уходит,
  /// как только принтер станции ответит, — по порядку, за тикетами, что
  /// стоят перед ним на той же станции. Тикеты заказов сюда не попадают: у
  /// них своя очередь в базе (printedAt), её ведёт AutoPrintService.
  ///
  /// В памяти процесса: перезапуск бокса её теряет. Тикет старше
  /// PAPER_QUEUE_MAX_MS уже никому не поможет и снимается с записью в лог.
  private readonly paperQueue: { stationId: string; ticket: string; label: string; since: number }[] = [];
  private paperTimer: NodeJS.Timeout | null = null;

  /// Тикеты, ждущие принтера: для тестов и для лога.
  queuedPaper(): { stationId: string; label: string; since: number }[] {
    return this.paperQueue.map(({ stationId, label, since }) => ({ stationId, label, since }));
  }

  /// Печатает тикет, а не вышедший ставит в очередь. Если у станции уже есть
  /// ждущие тикеты, новый встаёт за ними, не обгоняя: «изменено» не должно
  /// выйти раньше заказа, который оно меняет.
  private async printOrQueue(
    station: { id: string; name: string; printerIp: string | null; printerPort: number; printerModel: string },
    ticket: string,
    label: string,
  ): Promise<{ success: boolean; error?: string; queued?: boolean }> {
    if (this.paperQueue.some((j) => j.stationId === station.id)) {
      this.paperQueue.push({ stationId: station.id, ticket, label, since: Date.now() });
      this.logger.warn(`${label}: waits behind earlier tickets for "${station.name}"`);
      this.drainPaperSoon(0);
      return { success: false, error: 'queued behind earlier tickets', queued: true };
    }
    const result = await this.printTo(station, ticket);
    if (!result.success) {
      this.paperQueue.push({ stationId: station.id, ticket, label, since: Date.now() });
      this.logger.warn(`${label}: did not reach "${station.name}" (${result.error}) — queued, will retry`);
      this.drainPaperSoon();
      return { ...result, queued: true };
    }
    return result;
  }

  private drainPaperSoon(delayMs = paperRetryMs()): void {
    if (this.paperTimer) return;
    this.paperTimer = setTimeout(() => {
      this.paperTimer = null;
      detached(this.logger, 'paper queue', this.drainPaper());
    }, delayMs);
    this.paperTimer.unref();
  }

  /// Один проход по очереди: каждой станции — её тикеты по порядку, пока
  /// принтер берёт; первый отказ останавливает станцию до следующего прохода.
  /// Адрес принтера читается заново: его могли поправить, пока тикет ждал.
  async drainPaper(): Promise<number> {
    let printed = 0;
    const tooOld = Date.now() - paperQueueMaxMs();
    for (let i = this.paperQueue.length - 1; i >= 0; i--) {
      if (this.paperQueue[i].since < tooOld) {
        this.logger.error(`${this.paperQueue[i].label}: dropped after waiting too long for the printer`);
        this.paperQueue.splice(i, 1);
      }
    }
    const stationIds = [...new Set(this.paperQueue.map((j) => j.stationId))];
    for (const stationId of stationIds) {
      const station = await this.prisma.kitchenStation.findUnique({ where: { id: stationId } });
      if (!station?.printerIp) {
        // Станцию удалили или убрали ей принтер — печатать некуда.
        for (let i = this.paperQueue.length - 1; i >= 0; i--) {
          if (this.paperQueue[i].stationId === stationId) this.paperQueue.splice(i, 1);
        }
        continue;
      }
      for (;;) {
        const job = this.paperQueue.find((j) => j.stationId === stationId);
        if (!job) break;
        const result = await this.printTo(station, job.ticket);
        if (!result.success) break;
        this.paperQueue.splice(this.paperQueue.indexOf(job), 1);
        printed += 1;
        this.logger.log(`${job.label}: printed on "${station.name}" from the queue`);
      }
    }
    if (this.paperQueue.length > 0) this.drainPaperSoon();
    return printed;
  }

  // ---------------------------------------------------------------------
  // Экран вместо бумаги (9 дек 2026, как в iiko)
  // ---------------------------------------------------------------------

  /// У станции открыт экран кухни, и её бумажный тикет на новый заказ не
  /// нужен: повар видит заказ на экране, а бумага выйдет после «готово»
  /// чеком подачи.
  ///
  /// Только для станции «Принтер». «Экран» бумаги и так не получает, а
  /// «Принтер + экран» выбран нарочно — кухне нужна бумага и с экраном.
  /// Станция без экрана печатает как всегда: для кафе без экранов не
  /// меняется ничего.
  private screenTakesPaper(station: StationMode): boolean {
    return station.ticketMode === 'PRINTER' && this.screens?.isLive(station.id) === true;
  }

  /// Готовность на этой станции отмечают с экрана: режим «Экран» или
  /// «Принтер + экран», либо прямо сейчас открыт экран.
  private cooksOnScreen(station: StationMode | undefined): boolean {
    if (!station) return false;
    return station.ticketMode !== 'PRINTER' || this.screens?.isLive(station.id) === true;
  }

  /// «Готово» на этой станции печатает чек подачи: станция работает с
  /// экрана без бумаги — режим «Экран» или «Принтер» с открытым экраном.
  /// «Принтер + экран» бумагу на заказ уже получил, второй лист ему не нужен.
  private servesBySlip(station: StationMode | undefined): boolean {
    if (!station) return false;
    return station.ticketMode === 'SCREEN' || this.screenTakesPaper(station);
  }

  /// Строки, чей тикет не напечатан, потому что их станция была на экране:
  /// станция → строка → когда. Если экран пропадёт, а строку так никто и не
  /// взял, она уйдёт на бумагу ([printHeldFor]). В памяти: после перезапуска
  /// бокса это забывается, но и экраны тогда переподключаются заново.
  private readonly heldForScreen = new Map<string, Map<string, number>>();

  private hold(stationId: string, itemIds: string[]): void {
    const cutoff = Date.now() - KitchenService.PASS_WINDOW_MS;
    for (const [id, lines] of this.heldForScreen) {
      for (const [itemId, at] of lines) if (at < cutoff) lines.delete(itemId);
      if (lines.size === 0) this.heldForScreen.delete(id);
    }
    const lines = this.heldForScreen.get(stationId) ?? new Map<string, number>();
    for (const itemId of itemIds) lines.set(itemId, Date.now());
    this.heldForScreen.set(stationId, lines);
  }

  /// Экран станции пропал: печатает обычный тикет на то, что он держал и что
  /// повар так и не взял в работу. Строка, которую повар уже начал или
  /// закончил на экране, известна кухне — её не печатаем. Возвращает, сколько
  /// тикетов вышло.
  async printHeldFor(stationId: string): Promise<number> {
    const held = this.heldForScreen.get(stationId);
    if (!held || held.size === 0) return 0;
    const station = await this.prisma.kitchenStation.findUnique({ where: { id: stationId } });
    if (!station || station.ticketMode === 'SCREEN' || !station.printerIp) {
      this.heldForScreen.delete(stationId);
      return 0;
    }
    // Экран успел вернуться — печатать нечего.
    if (this.screenTakesPaper(station)) return 0;

    const orders = await this.prisma.order.findMany({
      where: {
        ...this.onThePass(station.branchId),
        items: { some: { id: { in: [...held.keys()] } } },
      },
      include: {
        items: {
          where: {
            id: { in: [...held.keys()] },
            cancelledAt: null,
            kitchenStatus: 'PENDING',
            lockedAt: { not: null },
          },
          include: {
            extras: true,
            comboSlots: { include: { options: { include: { extras: true } } } },
          },
          orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
        },
        table: { select: { name: true, hall: { select: { name: true } } } },
      },
      orderBy: { sentAt: 'asc' },
    });

    const severalHalls = await this.hasSeveralHalls(station.branchId);
    const lang = this.langOf(station);
    let printed = 0;
    const done = new Set<string>();
    for (const order of orders) {
      if (order.items.length === 0) continue;
      await this.fillMissingNames(order.items);
      const routed = await this.routeToStations(order.branchId, order.items);
      const jobs = order.items
        .map((i) => routed.get(i.id)?.get(stationId))
        .filter((j): j is StationJob => !!j);
      if (jobs.length === 0) continue;
      const where = order.table
        ? severalHalls
          ? `${order.table.hall.name} / ${order.table.name}`
          : order.table.name
        : undefined;
      const result = await this.printTo(
        station,
        buildTicket({
          paperWidth: station.paperWidth,
          stationName: station.name,
          orderNumber: order.orderNumber,
          lang,
          tableLabel: where,
          orderType: order.orderType,
          orderNote: order.note,
          items: jobs.flatMap((job) => this.kitchenLinesFor(job, lang)),
        }),
      );
      if (result.success) {
        printed += 1;
        for (const job of jobs) done.add(job.item.id);
        this.logger.log(
          `Screen of "${station.name}" is gone — order #${order.orderNumber} printed on paper`,
        );
      } else {
        this.logger.error(
          `Screen of "${station.name}" is gone and order #${order.orderNumber} did not print: ${result.error}`,
        );
      }
    }
    // Что напечатано, и что уже не ждёт (взято, готово, отменено, унесено), —
    // больше не держим. Не напечатанное из-за принтера остаётся до следующей
    // пропажи экрана: повторять печать здесь в цикле некому.
    const stillWaiting = new Set(
      orders.flatMap((o) => o.items.map((i) => i.id)).filter((id) => !done.has(id)),
    );
    for (const itemId of [...held.keys()]) if (!stillWaiting.has(itemId)) held.delete(itemId);
    if (held.size === 0) this.heldForScreen.delete(stationId);
    return printed;
  }

  /// Строки, отмеченные «готово», ждут чека подачи по заказу.
  private readonly serveSlipQueue = new Map<
    string,
    { items: Set<string>; timer: NodeJS.Timeout }
  >();

  /// Строка стала готовой — через короткую паузу выйдет чек подачи. Несколько
  /// «готово» по одному заказу подряд собираются в один чек.
  private queueServeSlip(orderId: string, itemId: string): void {
    const entry = this.serveSlipQueue.get(orderId);
    const items = entry?.items ?? new Set<string>();
    if (entry) clearTimeout(entry.timer);
    items.add(itemId);
    const timer = setTimeout(() => {
      this.serveSlipQueue.delete(orderId);
      detached(this.logger, `serve slip ${orderId}`, this.printServeSlips(orderId, [...items]));
    }, serveSlipDelayMs());
    timer.unref();
    this.serveSlipQueue.set(orderId, { items, timer });
  }

  /// Печатает накопленные чеки подачи сразу, не дожидаясь паузы. Для тестов
  /// и для остановки.
  async flushServeSlips(): Promise<number> {
    const queued = [...this.serveSlipQueue];
    this.serveSlipQueue.clear();
    let printed = 0;
    for (const [orderId, entry] of queued) {
      clearTimeout(entry.timer);
      printed += await this.printServeSlips(orderId, [...entry.items]);
    }
    return printed;
  }

  /// Чек подачи на строки заказа, которые повар отметил готовыми.
  ///
  /// Только для строк, чья станция работает с экрана без бумаги
  /// ([servesBySlip]): у бумажной станции тикет уже на руках, а «Принтер +
  /// экран» его тоже получил. Куда печатать: на принтер стола раздачи — там
  /// заказ собирают и оттуда уносят; если раздачи с принтером нет — на
  /// принтер самой станции. Строки бара — на принтер бара: бар отдаёт
  /// напитки сам и на раздачу их не носят.
  ///
  /// Как любая печать — без гарантии: сломанный принтер не мешает кухне.
  /// Возвращает, сколько чеков вышло.
  async printServeSlips(orderId: string, itemIds: string[]): Promise<number> {
    if (itemIds.length === 0) return 0;
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: {
        items: {
          where: { id: { in: itemIds }, kitchenStatus: 'READY', cancelledAt: null },
          include: {
            extras: true,
            comboSlots: { include: { options: { include: { extras: true } } } },
          },
          orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
        },
        table: { select: { name: true, hall: { select: { name: true } } } },
      },
    });
    if (!order || order.orderStatus === 'CANCELLED' || order.items.length === 0) return 0;

    const stations = await this.prisma.kitchenStation.findMany({
      where: { branchId: order.branchId },
    });
    const byId = new Map(stations.map((st) => [st.id, st]));
    const printable = (st: (typeof stations)[number]) =>
      st.isActive && st.ticketMode !== 'SCREEN' && !!st.printerIp;
    const passPrinters = stations.filter((st) => st.printsAll && printable(st));

    await this.fillMissingNames(order.items);
    const routed = await this.routeToStations(order.branchId, order.items);
    const slips = new Map<string, { jobs: StationJob[]; cooks: Set<string> }>();
    for (const item of order.items) {
      for (const [cookId, job] of routed.get(item.id) ?? []) {
        if (job.shared) continue;
        const cook = byId.get(cookId);
        if (!cook || !this.servesBySlip(cook)) continue;
        const own = printable(cook) ? [cook] : [];
        const targets = cook.isBar || passPrinters.length === 0 ? own : passPrinters;
        for (const target of targets) {
          const slip = slips.get(target.id) ?? { jobs: [], cooks: new Set<string>() };
          slip.jobs.push(job);
          slip.cooks.add(cook.name);
          slips.set(target.id, slip);
        }
      }
    }
    if (slips.size === 0) return 0;

    const waiter =
      order.orderType !== 'DELIVERY' && order.servedBy
        ? ((
            await this.prisma.user.findUnique({
              where: { id: order.servedBy },
              select: { username: true },
            })
          )?.username ?? null)
        : null;
    const where = order.table
      ? (await this.hasSeveralHalls(order.branchId))
        ? `${order.table.hall.name} / ${order.table.name}`
        : order.table.name
      : undefined;

    let printed = 0;
    for (const [targetId, slip] of slips) {
      const target = byId.get(targetId)!;
      const lang = this.langOf(target);
      const result = await this.printOrQueue(
        target,
        buildServeTicket({
          paperWidth: target.paperWidth,
          orderNumber: order.orderNumber,
          lang,
          tableLabel: where,
          orderType: order.orderType,
          waiterName: waiter,
          readyAt: [...slip.cooks],
          items: slip.jobs.flatMap((job) => this.kitchenLinesFor(job, lang)),
        }), `Serve slip #${order.orderNumber}`,
      );
      if (result.success) {
        printed += 1;
        this.logger.log(`Serve slip for order #${order.orderNumber} printed on "${target.name}"`);
      } else {
        this.logger.warn(
          `Serve slip for order #${order.orderNumber} did not reach "${target.name}": ${result.error}`,
        );
      }
    }
    return printed;
  }

  /// Which stations already have a line's ticket on paper, while the line as
  /// a whole is not yet printed.
  ///
  /// A line counts as printed only once every one of its stations took it,
  /// and the auto-print retries whatever is not printed. A dish on three
  /// stations (card #176) with one printer down was sent again to all three
  /// on every retry — Lounge Bar, 5 Dec: the same ticket three times on each
  /// station. A retry now goes only to the stations still owed the paper.
  ///
  /// In memory on purpose: a box restart mid-retry costs at most one repeat,
  /// and nothing outside this process needs to know.
  /// Delivery orders whose courier slip is out, by when. In memory, like
  /// ticketSentTo: a box restarted mid-service prints a slip again at most
  /// once, which is cheaper than a courier leaving without one.
  private readonly courierSlipAt = new Map<string, number>();
  private readonly ticketSentTo = new Map<string, { stations: Set<string>; at: number }>();

  // ---------------------------------------------------------------------
  // Stations
  // ---------------------------------------------------------------------

  /// Sorted by name so a station keeps its place in the console's list after
  /// an edit — Postgres returns rows in heap order, which shuffles on update.
  /// `dishCount` rides along so the console can warn what a delete detaches.
  async listStations(ctx: RequestContext) {
    const stations = await this.prisma.kitchenStation.findMany({
      where: { branchId: ctx.branchId },
      orderBy: { name: 'asc' },
      include: { _count: { select: { dishes: true } } },
    });
    return stations.map(({ _count, ...station }) => ({
      ...station,
      dishCount: _count.dishes,
    }));
  }

  async createStation(ctx: RequestContext, dto: CreateStationDto) {
    await this.assertNameIsFree(ctx.branchId, dto.name);
    return this.prisma.kitchenStation.create({ data: { branchId: ctx.branchId, ...dto } });
  }

  async updateStation(ctx: RequestContext, id: string, dto: UpdateStationDto) {
    await this.findOwnedStation(id, ctx.branchId);
    if (dto.name !== undefined) {
      await this.assertNameIsFree(ctx.branchId, dto.name, id);
    }
    return this.prisma.kitchenStation.update({ where: { id }, data: dto });
  }

  /// A dish must have a station, so a station still holding dishes cannot be
  /// deleted — they would have nowhere to print. Move them first; the message
  /// says how many there are.
  async deleteStation(ctx: RequestContext, id: string) {
    await this.findOwnedStation(id, ctx.branchId);
    const dishCount = await this.prisma.dish.count({ where: { kitchenStationId: id } });
    if (dishCount > 0) {
      throw new ConflictException(
        `${dishCount} dish(es) still print here — move them to another station first`,
      );
    }
    // Its place as somebody's extra station goes with it (card #176). The
    // links have no foreign key — they are synced and may arrive before the
    // station — so nothing would remove them on its own; a link left behind
    // would only be skipped at print time, but there is no reason to keep it.
    const [, gone] = await this.prisma.$transaction([
      this.prisma.dishKitchenStation.deleteMany({ where: { kitchenStationId: id } }),
      this.prisma.kitchenStation.delete({ where: { id } }),
    ]);
    return gone;
  }

  /// Two stations sharing a name make the dish-routing picker unusable —
  /// there is no way to tell which "Bar" a dish is going to.
  private async assertNameIsFree(branchId: string, name: string, exceptId?: string) {
    const clash = await this.prisma.kitchenStation.findFirst({
      where: {
        branchId,
        name: { equals: name, mode: 'insensitive' },
        ...(exceptId ? { id: { not: exceptId } } : {}),
      },
      select: { id: true },
    });
    if (clash) {
      throw new ConflictException(`A station named "${name}" already exists`);
    }
  }

  /// Live condition of a station's printer, for the console's test button.
  /// A station with no address has nothing to ask, which is its own answer.
  /// Asks the station's printer how it is and, when `print` is set and
  /// nothing stands in the way, prints a test page laid out for the paper the
  /// station is set to — the way a cafe sees that the setting is right.
  ///
  /// Without `print` this is the status probe it always was: a till from
  /// before the test page sends no body and gets no paper.
  async testStation(
    ctx: RequestContext,
    id: string,
    print = false,
  ): Promise<PrinterStatus & { fault: string | null; printed?: boolean; printError?: string }> {
    const station = await this.findOwnedStation(id, ctx.branchId);
    if (!station.printerIp) {
      throw new BadRequestException('This station has no printer address');
    }
    const status = await probeStatus(station.printerIp, station.printerPort);
    const fault = blockingFault(status);
    if (!print) return { ...status, fault };
    if (fault) return { ...status, fault, printed: false };
    const result = await this.printTo(station, buildTestPage({
        printerName: station.name,
        lang: this.langOf(station),
        paperWidth: station.paperWidth,
      }),
    );
    return { ...status, fault, printed: result.success, printError: result.error };
  }

  /// Sends paper to a station's printer, encoded for the make it is.
  private printTo(
    station: { printerIp: string | null; printerPort: number; printerModel: string },
    ticket: string,
  ) {
    return sendTicket(station.printerIp!, station.printerPort, ticket, undefined, station.printerModel);
  }

  /// A station's language, falling back to English if the column ever holds
  /// something the builders do not know.
  private langOf(station: { language: string }): TicketLang {
    return isTicketLang(station.language) ? station.language : 'en';
  }

  private async findOwnedStation(id: string, branchId: string) {
    // A malformed id is a miss, not a crash — Prisma raises P2023 on anything
    // that is not a uuid, which would otherwise surface as a 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('Kitchen station not found');
    const station = await this.prisma.kitchenStation.findUnique({ where: { id } });
    if (!station || station.branchId !== branchId) {
      throw new NotFoundException('Kitchen station not found');
    }
    return station;
  }

  /// Tell the stations still working on an order that its guests have moved.
  ///
  /// Only the stations that have something of this order on the rail: a
  /// kitchen that finished its part half an hour ago has nothing left to
  /// carry anywhere. A screen station is told by its queue, which re-reads
  /// the table with everything else.
  ///
  /// A place is a table's name, or an order kind (`{ orderType }`) when the
  /// order left the tables for «С собой», «Доставка» or «Персонал», or came
  /// from one — that one is written in each station's own language.
  async printMoveNotice(
    order: { orderNumber: number },
    stationIds: string[],
    fromLabel: MovePlace,
    toLabel: MovePlace,
  ): Promise<void> {
    const cooking = await this.prisma.kitchenStation.findMany({
      where: { id: { in: [...new Set(stationIds)] } },
    });
    // The pass carries the plates to the table — it needs the new one most.
    // A table move that touches only the bar's drinks is the bar's news alone.
    const pass = cooking.some((c) => !c.isBar)
      ? await this.prisma.kitchenStation.findMany({
          where: {
            branchId: cooking[0].branchId,
            isActive: true,
            printsAll: true,
            id: { notIn: cooking.map((c) => c.id) },
          },
        })
      : [];
    const stations = [...cooking, ...pass];

    for (const station of stations) {
      if (station.ticketMode === 'SCREEN' || this.screenTakesPaper(station) || !station.printerIp) {
        continue;
      }
      const result = await this.printOrQueue(station, buildMoveTicket({
          stationName: station.name,
          orderNumber: order.orderNumber,
          fromLabel: placeLabel(fromLabel, this.langOf(station)),
          toLabel: placeLabel(toLabel, this.langOf(station)),
          lang: this.langOf(station),
          paperWidth: station.paperWidth,
        }), `Move notice #${order.orderNumber}`,
      );
      if (!result.success) {
        this.logger.error(
          `Move notice for order #${order.orderNumber} did not reach ${station.name}: ${result.error}`,
        );
      }
    }
  }

  // ---------------------------------------------------------------------
  // Live KDS view
  // ---------------------------------------------------------------------

  /// A bill closed longer ago than this is yesterday's service, whatever it
  /// says about being handed over. Without the bound, a box that has been
  /// running since before `served_at` existed would put every paid order it
  /// ever took back on the pass: those rows have no handover recorded and
  /// never will.
  private static readonly PASS_WINDOW_MS = 12 * 60 * 60 * 1000;

  /// How long a cancellation stays on a kitchen screen that asked to see
  /// them. Long enough for a cook at the far end of the line to look up and
  /// notice; short enough that the pass does not fill with dead tickets. The
  /// screen can also dismiss one sooner.
  static readonly CANCELLED_SHOWN_MS = 10 * 60 * 1000;

  /// Orders the kitchen had and that were cancelled before anyone carried
  /// them out — the ones a cook may still be cooking.
  private cancelledOffThePass(branchId: string, since: Date) {
    return {
      branchId,
      sentAt: { not: null },
      servedAt: null,
      orderStatus: 'CANCELLED' as const,
      cancelledAt: { gte: since },
    };
  }

  /// Whether this branch has more than one room to tell apart.
  ///
  /// A cook reading "Table 1" cannot tell the terrace from the main hall, and
  /// table names are not unique across halls — two rooms may each have a 1.
  /// A cafe with one room, though, would get its only hall's name stamped on
  /// every ticket, so the hall is carried only where it decides something.
  private async hasSeveralHalls(branchId: string): Promise<boolean> {
    const halls = await this.prisma.hall.count({
      where: { branchId, isActive: true },
    });
    return halls > 1;
  }

  /// Which orders belong on the kitchen's pass.
  ///
  /// The kitchen follows the dishes, not the bill. A takeaway is paid for at
  /// the counter while it is still being cooked — that closes the order — and
  /// keying the pass on orderStatus made the ticket vanish mid-service, with
  /// the food still in the pan. What takes a ticket off the pass is the
  /// handover (`servedAt`, card #73), not the money.
  private onThePass(branchId: string) {
    return {
      branchId,
      // Nothing the kitchen was never told about.
      sentAt: { not: null },
      // Handed over, so finished — whoever recorded it.
      servedAt: null,
      orderStatus: { not: 'CANCELLED' as const },
      OR: [
        { closedAt: null },
        {
          closedAt: {
            gt: new Date(Date.now() - KitchenService.PASS_WINDOW_MS),
          },
        },
      ],
    };
  }

  listKitchenOrders(ctx: RequestContext, query: KitchenOrderQueryDto) {
    return this.prisma.order.findMany({
      where: query.status
        ? { branchId: ctx.branchId, orderStatus: query.status }
        : this.onThePass(ctx.branchId),
      include: {
        items: { include: { extras: true, comboSlots: { include: { options: { include: { extras: true } } } } } },
        table: true,
      },
      orderBy: { sentAt: 'asc' },
    });
  }

  /// What one kitchen screen has to make right now.
  ///
  /// Not the same thing as [listKitchenOrders], which hands a whole order to
  /// whoever asks: a station is shown its own work and nothing else, down to
  /// the individual slots of a combo, because the grill has no use for the
  /// drink that came with the burger.
  ///
  /// Routing is worked out here rather than read off the line, so a combo —
  /// which has no station of its own — lands on the screens that make its
  /// parts, exactly as it lands on the printers that print them.
  ///
  /// With `includeCancelled` the screen also gets what was called off in the
  /// last [CANCELLED_SHOWN_MS]: an order cancelled after the kitchen had it,
  /// marked `cancelled`, and single lines taken off a live order, marked the
  /// same way on the line. Without the flag nothing changes — a screen from
  /// before this knows no "cancelled" and would put the ticket up as work.
  async queue(ctx: RequestContext, query: KitchenQueueQueryDto) {
    const since = new Date(Date.now() - KitchenService.CANCELLED_SHOWN_MS);
    // Oldest first: a kitchen queue is a queue.
    const orderBy = [{ sentAt: 'asc' as const }, { createdAt: 'asc' as const }];
    // Двумя запросами, а не одним с OR: живому тикету нужны только строки, по
    // которым ещё есть работа, а отменённому — все, какие кухня держала.
    // Одним запросом фильтр строк был бы общий, и отменённый заказ приходил
    // бы пустым (см. everyLockedLine).
    const live = await this.prisma.order.findMany({
      where: this.onThePass(ctx.branchId),
      include: query.includeCancelled
        ? withCancelledSince(since)
        : KITCHEN_TICKET_INCLUDE,
      orderBy,
    });
    const calledOff = query.includeCancelled
      ? await this.prisma.order.findMany({
          where: this.cancelledOffThePass(ctx.branchId, since),
          include: everyLockedLine(),
          orderBy,
        })
      : [];
    const orders = [...live, ...calledOff].sort(
      (a, b) =>
        (a.sentAt?.getTime() ?? 0) - (b.sentAt?.getTime() ?? 0) ||
        a.createdAt.getTime() - b.createdAt.getTime(),
    );
    return this.buildTickets(ctx.branchId, orders, query.stationId, query.includeShared);
  }

  /// What this station finished and the floor carried away.
  ///
  /// A ticket leaves the pass the moment the order is handed over, and until
  /// now that was the last anyone saw of it: a cook who finished the wrong
  /// dish, or dropped it on the way, had nothing to point at. This is the
  /// same tickets the queue draws, read back from the other end.
  ///
  /// "Finished" means handed over — `servedAt` — not "paid for". A takeaway
  /// is paid while it is still cooking, and that tells nobody the food left
  /// the kitchen. The window is the pass's own: what happened this shift.
  async done(ctx: RequestContext, query: KitchenDoneQueryDto) {
    const orders = await this.prisma.order.findMany({
      where: {
        branchId: ctx.branchId,
        sentAt: { not: null },
        servedAt: {
          not: null,
          gte: new Date(Date.now() - KitchenService.PASS_WINDOW_MS),
        },
        orderStatus: { not: 'CANCELLED' },
      },
      include: KITCHEN_TICKET_INCLUDE,
      // Newest first: the mistake a cook is looking for is the last one.
      orderBy: [{ servedAt: 'desc' }],
      take: query.limit ?? 20,
    });
    return this.buildTickets(ctx.branchId, orders, query.stationId, query.includeShared);
  }

  private async buildTickets(
    branchId: string,
    orders: KitchenTicketOrder[],
    stationId?: string,
    /// Also lines this station has only as a dish's extra station (#176).
    includeShared = false,
  ) {
    const severalHalls = await this.hasSeveralHalls(branchId);
    const modes = new Map(
      (
        await this.prisma.kitchenStation.findMany({
          where: { branchId },
          select: { id: true, ticketMode: true },
        })
      ).map((st) => [st.id, st]),
    );
    const tickets: {
      id: string;
      orderNumber: number;
      orderType: string;
      orderStatus: string;
      tableName: string | null;
      /// The room the table is in, when the branch has more than one. Null in
      /// a one-room cafe, where it would be on every ticket and tell nobody
      /// anything.
      hallName: string | null;
      note: string | null;
        sentAt: Date | null;
      /// When the floor carried it away. Null while it is still on the pass.
      servedAt: Date | null;
      createdAt: Date;
      /// Longest line on this ticket, in minutes — null when nothing on it is
      /// timed. The rule is the max rather than the sum because a kitchen
      /// cooks a ticket in parallel: the guest waits for the slowest dish,
      /// not for all of them end to end.
      prepMinutes: number | null;
      /// The whole order was called off after the kitchen had it. Only ever
      /// true on a screen that asked for cancellations (`includeCancelled`).
      cancelled: boolean;
      cancelledAt: Date | null;
      /// Why, in the words of whoever cancelled it — the same text the stop
      /// ticket prints.
      cancelReason: string | null;
      items: (ReturnType<KitchenService['queueLine']> & { viewOnly: boolean })[];
    }[] = [];
    for (const order of orders) {
      if (order.items.length === 0) continue;
      const routed = await this.routeToStations(branchId, order.items);

      const items: (ReturnType<KitchenService['queueLine']> & { viewOnly: boolean })[] = [];
      for (const item of order.items) {
        const destinations = routed.get(item.id);
        // Routes to no station at all — a bottle of water the kitchen never
        // sees. It is on the bill, not on this screen.
        if (!destinations) continue;
        // Станции, которые эту строку готовят, и есть ли у кого-то из них
        // экран, чтобы сказать «готово» самим.
        const cooks = [...destinations].filter(([, j]) => !j.shared).map(([id]) => id);
        const cookOnScreen = cooks.some((id) => this.cooksOnScreen(modes.get(id)));
        for (const [lineStationId, job] of destinations) {
          if (stationId && lineStationId !== stationId) continue;
          // Экран «все станции» уже видит строку у станции, которая её
          // готовит: копия раздачи там была бы повтором.
          if (!stationId && job.pass) continue;
          // Раздача отмечает готовность сама, если у станции, которая
          // готовит, экрана нет (бумажная кухня, Lounge Bar 9 дек 2026):
          // иначе «готово» сказать было бы некому, а экран раздачи стоял
          // пустым — старый экран про «только для просмотра» не знает и
          // таких строк не просил.
          const viewOnly = job.shared === true && !(job.pass && !cookOnScreen);
          // A screen from before #176 would let a cook mark ready a line
          // another station is cooking, so it is never shown one.
          if (viewOnly && !includeShared) continue;
          items.push({
            ...this.queueLine(item, lineStationId, job.slots, linePrepMinutes(item)),
            viewOnly,
          });
        }
      }

      if (items.length === 0) continue;
      tickets.push({
        id: order.id,
        orderNumber: order.orderNumber,
        orderType: order.orderType,
        orderStatus: order.orderStatus,
        tableName: order.table?.name ?? null,
        hallName: severalHalls ? (order.table?.hall.name ?? null) : null,
        note: order.note,
        sentAt: order.sentAt,
        servedAt: order.servedAt,
        createdAt: order.createdAt,
        prepMinutes: longestOf(items.map((i) => i.prepMinutes)),
        cancelled: order.orderStatus === 'CANCELLED',
        cancelledAt: order.orderStatus === 'CANCELLED' ? order.cancelledAt : null,
        cancelReason:
          order.orderStatus === 'CANCELLED' ? order.cancelledReason : null,
        items,
      });
    }
    return tickets;
  }

  /// One line of a station's queue: the order line narrowed to this station's
  /// share of it. A combo split across two stations produces one of these per
  /// station, both carrying the same line id — which is what the screen sends
  /// back, because status belongs to the line, not to the half of it.
  /// Строке есть что сказать о своей отмене: её снял кассир или о ней
  /// попросил официант. У живой строки причина пуста, и слать её как null
  /// честнее, чем старую запись, оставшуюся от отменённой и возвращённой.
  private cancelTold(item: {
    cancelRequestedAt: Date | null;
    cancelledAt: Date | null;
  }): boolean {
    return item.cancelledAt !== null || item.cancelRequestedAt !== null;
  }

  private queueLine(
    item: {
      id: string;
      /// Which dish this line is, so a cook can say that dish has run out.
      /// Null for a combo — a combo is not a dish, and running out of one
      /// of its halves is a statement about that half.
      dishId: string | null;
      itemType: string;
      nameSnapshot: string;
      nameRuSnapshot: string | null;
      nameTmSnapshot: string | null;
      /// Which portion, as it was named when the line was taken, in the
      /// three languages the screens print in. A cook handed "Pizza" with no
      /// size has to come out and ask.
      variantName: string | null;
      variantNameRu: string | null;
      variantNameTm: string | null;
      quantity: number;
      note: string | null;
      roundNumber: number;
      kitchenStatus: string;
      kitchenStartedAt: Date | null;
      kitchenReadyAt: Date | null;
      cancelRequestedAt: Date | null;
      cancelledAt: Date | null;
      cancelReason: string | null;
      cancelNote: string | null;
      extras: { nameSnapshot: string; nameRuSnapshot: string | null; nameTmSnapshot: string | null }[];
    },
    stationId: string,
    slots: TicketComboSlot[],
    prepMinutes: number | null,
  ) {
    const name = (n: {
      nameSnapshot: string;
      nameRuSnapshot?: string | null;
      nameTmSnapshot?: string | null;
    }) => ({
      nameSnapshot: n.nameSnapshot,
      nameRuSnapshot: n.nameRuSnapshot ?? null,
      nameTmSnapshot: n.nameTmSnapshot ?? null,
    });

    return {
      id: item.id,
      dishId: item.dishId,
      stationId,
      itemType: item.itemType,
      prepMinutes,
      ...name(item),
      variantName: item.variantName,
      variantNameRu: item.variantNameRu,
      variantNameTm: item.variantNameTm,
      quantity: item.quantity,
      note: item.note,
      roundNumber: item.roundNumber,
      kitchenStatus: item.kitchenStatus,
      // When it was taken and when it went up. The screen shows both: a pass
      // manages by how long things have been standing, not by their status.
      startedAt: item.kitchenStartedAt,
      readyAt: item.kitchenReadyAt,
      // A line the kitchen already refused, still on screen until the cashier
      // settles it. Shown struck through rather than hidden, so nobody cooks
      // it twice over.
      cancelRequested: item.cancelRequestedAt !== null,
      // Taken off the order for good. Only reaches a screen that asked for
      // cancellations — everywhere else such a line is filtered out before
      // it gets here, as it always was.
      cancelled: item.cancelledAt !== null || item.kitchenStatus === 'CANCELLED',
      // Почему эту строку сняли — то же, что печатает бумага об отмене.
      // Станции с экраном бумага не приходит вовсе, и до сих пор повар,
      // уже поставивший блюдо на огонь, видел только, что оно зачёркнуто.
      // Пояснение кассира идёт рядом: «Другое» без слов ничего не говорит.
      cancelReason: this.cancelTold(item) ? item.cancelReason : null,
      cancelNote: this.cancelTold(item) ? item.cancelNote : null,
      extras: item.extras.map(name),
      comboSlots: slots.map((slot) => ({
        ...name(slot),
        options: slot.options.map((option) => ({
          ...name(option),
          extras: (option.extras ?? []).map(name),
        })),
      })),
    };
  }

  /// Из чего готовить эту строку — техкарта, как её видит повар.
  ///
  /// Считается по той же развязке, по которой склад списывает продукты
  /// (`StockLedgerService.saleDrafts`): у порции может быть своя карта, и
  /// тогда стоит она, а не карта блюда — большой плов это другой рецепт, а
  /// не та же тарелка побольше (карточка #131). Добавки и слоты комбо несут
  /// свои карты. Повторять правило здесь, а не угадывать своё, важно: карта
  /// на экране и продукты, которые спишутся со склада, должны сойтись.
  ///
  /// Количества — на одну порцию. Сколько порций, видно на самой карточке, и
  /// умножать за повара цифру, которую он читает из рецепта, было бы хуже:
  /// рецепт он знает в расчёте на порцию.
  ///
  /// Денег здесь нет и не будет: себестоимость — не то, что висит на стене
  /// кухни. Она осталась в `/stock/recipes`, за правом `stock.view`.
  async techCard(ctx: RequestContext, itemId: string) {
    const item = await this.prisma.orderItem.findFirst({
      where: { id: itemId, order: { branchId: ctx.branchId } },
      include: {
        extras: true,
        comboSlots: { include: { options: { include: { extras: true } } } },
        order: { select: { orderType: true } },
      },
    });
    if (!item) throw new NotFoundException('Line not found');

    // Порции со своей картой. Пустой набор — значит карта у блюда одна на
    // все порции, и это нормальный случай, а не недоделка.
    const sized = new Set(
      (
        await this.prisma.stockRecipeLine.findMany({
          where: { branchId: ctx.branchId, ownerKind: 'DISH_SIZE' },
          select: { ownerId: true },
          distinct: ['ownerId'],
        })
      ).map((r) => r.ownerId),
    );

    type Part = { kind: Prisma.StockRecipeLineWhereInput['ownerKind']; id: string; label: string | null };
    const parts: Part[] = [];
    if (item.dishId) {
      const size = item.variantId && sized.has(item.variantId) ? item.variantId : null;
      parts.push(
        size
          ? { kind: 'DISH_SIZE', id: size, label: item.variantName ?? null }
          : { kind: 'DISH', id: item.dishId, label: null },
      );
    }
    for (const e of item.extras) {
      if (e.extraId) parts.push({ kind: 'EXTRA', id: e.extraId, label: e.nameSnapshot });
    }
    for (const slot of item.comboSlots) {
      for (const option of slot.options) {
        if (option.dishId) {
          parts.push({ kind: 'DISH', id: option.dishId, label: option.nameSnapshot });
        }
        for (const e of option.extras) {
          if (e.extraId) parts.push({ kind: 'EXTRA', id: e.extraId, label: e.nameSnapshot });
        }
      }
    }

    const recipe = parts.length
      ? await this.prisma.stockRecipeLine.findMany({
          where: {
            branchId: ctx.branchId,
            OR: parts.map((p) => ({ ownerKind: p.kind, ownerId: p.id })),
          },
          orderBy: { createdAt: 'asc' },
        })
      : [];

    const products = await this.prisma.stockProduct.findMany({
      where: { id: { in: [...new Set(recipe.map((l) => l.productId))] } },
      select: { id: true, nameEn: true, nameRu: true, nameTm: true, baseUnit: true },
    });
    const byId = new Map(products.map((p) => [p.id, p]));

    const lines = parts.flatMap((part) =>
      recipe
        .filter((l) => l.ownerKind === part.kind && l.ownerId === part.id)
        // Коробка на карточке заказа в зал сбивала бы с толку: её туда не
        // кладут, и склад её не спишет.
        .filter((l) => appliesTo(l, item.order.orderType))
        .map((l) => {
          const product = byId.get(l.productId);
          return {
            productId: l.productId,
            nameEn: product?.nameEn ?? null,
            nameRu: product?.nameRu ?? null,
            nameTm: product?.nameTm ?? null,
            unit: product?.baseUnit ?? null,
            qty: l.grossQty,
            // Что именно это даёт: само блюдо, порция, добавка, место в
            // комбо. Без подписи карта комбо читается как одна каша.
            partLabel: part.label,
          };
        }),
    );

    // Текстовый состав из карточки блюда — не рецепт, но пока рецепта нет,
    // это всё, что у повара есть.
    const dish = item.dishId
      ? await this.prisma.dish.findUnique({
          where: { id: item.dishId },
          select: { ingredientsEn: true, ingredientsRu: true, ingredientsTm: true },
        })
      : null;

    return {
      itemId: item.id,
      quantity: item.quantity,
      nameEn: item.nameSnapshot,
      nameRu: item.nameRuSnapshot,
      nameTm: item.nameTmSnapshot,
      variantName: item.variantName,
      variantNameRu: item.variantNameRu,
      variantNameTm: item.variantNameTm,
      lines,
      ingredientsEn: dish?.ingredientsEn ?? null,
      ingredientsRu: dish?.ingredientsRu ?? null,
      ingredientsTm: dish?.ingredientsTm ?? null,
    };
  }

  async updateItemStatus(
    ctx: RequestContext,
    itemId: string,
    status: 'PENDING' | 'COOKING' | 'READY' | 'CANCELLED',
  ) {
    const item = await this.prisma.orderItem.findUnique({
      where: { id: itemId },
      include: { order: true },
    });
    if (!item || item.order.branchId !== ctx.branchId) {
      throw new NotFoundException('Order item not found');
    }

    const now = new Date();
    await this.prisma.orderItem.update({
      where: { id: itemId },
      data: {
        kitchenStatus: status,
        // Stamped once, on the way past: a dish taken at 19:45 was taken at
        // 19:45 even if somebody presses the button twice. Going back to
        // PENDING is an undo, so it clears both — the line has not been
        // started after all.
        kitchenStartedAt:
          status === 'PENDING'
            ? null
            : (item.kitchenStartedAt ?? now),
        kitchenReadyAt:
          status === 'READY' ? (item.kitchenReadyAt ?? now) : null,
      },
    });
    // Recalling a line takes the order back off the floor.
    //
    // The pass only shows what has not been handed over, so a dish pulled
    // back from READY would otherwise go to neither screen: gone from the
    // queue because the order is served, and no longer in Done because the
    // cook is remaking it. The handover is undone for this line and for the
    // order — which is the truth, the guest is waiting again.
    if (status !== 'READY' && (item.order.servedAt !== null || item.served)) {
      await this.prisma.$transaction([
        this.prisma.orderItem.update({
          where: { id: itemId },
          data: { served: false, servedAt: null },
        }),
        this.prisma.order.update({
          where: { id: item.orderId },
          data: { servedAt: null },
        }),
      ]);
    }
    await this.syncOrderStatusFromItems(item.orderId);

    const order = await this.prisma.order.findUniqueOrThrow({
      where: { id: item.orderId },
      include: { items: { include: { extras: true, comboSlots: { include: { options: { include: { extras: true } } } } } } },
    });

    // A dish coming up is news for the floor — nobody walks out of the kitchen
    // to say so. Everything else is the same order moving along.
    await this.events.orderChanged(
      order,
      status === 'READY' ? 'ORDER_ITEM_READY' : 'ORDER_UPDATED',
      { ...order, ...changedItem(item) },
    );
    // And for the other screens: two cooks on one station both see it taken.
    this.events.kitchenQueueChanged(ctx.branchId, item.orderId);
    // Как в iiko: «готово» на экране — чек подачи (если станция работает с
    // экрана без бумаги; это решает printServeSlips). Только при переходе в
    // READY: повторное нажатие второй чек не печатает.
    if (status === 'READY' && item.kitchenStatus !== 'READY') {
      this.queueServeSlip(item.orderId, itemId);
    }
    return order;
  }

  /// The kitchen has run out of a dish — stop selling it.
  ///
  /// Until now only the office could do this, and only from the till or the
  /// website. The people who find out first are the ones standing at the
  /// stove, and they had to go and find somebody: meanwhile the tablets on
  /// the tables went on selling it.
  ///
  /// It writes the same `isActive` the till's own menu switch writes. One
  /// axis, one meaning — a dish is either on sale or it is not, and the box
  /// already refuses an inactive dish everywhere an order is built.
  ///
  /// Allowed under `kitchen.update_status`, the right to run the pass. It is
  /// deliberately not `menu.set_active`: giving the kitchen that would hand
  /// it the whole menu — prices, names, categories — to say one dish ran
  /// out. What this cannot do is edit anything; it flips one flag, and the
  /// till can flip it back.
  async setDishAvailability(
    ctx: RequestContext,
    dishId: string,
    available: boolean,
  ) {
    const dish = await this.prisma.dish.findUnique({ where: { id: dishId } });
    if (!dish || dish.branchId !== ctx.branchId || dish.deletedAt) {
      throw new NotFoundException('Dish not found');
    }

    const updated = await this.prisma.dish.update({
      where: { id: dishId },
      data: { isActive: available },
    });
    // The tablets on the tables are the reason this exists: a guest must
    // stop being offered it now, not at the next pull-to-refresh.
    this.events.menuChanged(ctx.branchId);
    return {
      id: updated.id,
      name: updated.nameEn,
      available: updated.isActive,
    };
  }

  /// The kitchen cannot make this one.
  ///
  /// It does not take the line off the order — that is money, and money is the
  /// cashier\'s. This raises the same request a waiter raises when a guest
  /// refuses a dish, so it lands in the till\'s existing queue of decisions
  /// with a reason attached.
  async rejectItem(ctx: RequestContext, itemId: string, dto: RejectItemDto) {
    const item = await this.prisma.orderItem.findUnique({
      where: { id: itemId },
      include: { order: true },
    });
    if (!item || item.order.branchId !== ctx.branchId) {
      throw new NotFoundException('Order item not found');
    }
    if (item.cancelledAt) throw new BadRequestException('This line is already cancelled');
    if (item.cancelRequestedAt) {
      throw new BadRequestException('This line is already waiting for a cashier');
    }

    await this.prisma.orderItem.update({
      where: { id: itemId },
      data: {
        cancelRequestedAt: new Date(),
        // Empty when the kitchen screen asked, which has no sign-in and so
        // nobody to name. The column is a uuid: an empty string is not one,
        // and writing it would fail the whole request.
        cancelRequestedBy: ctx.userId || null,
        cancelReason: dto.reason,
        cancelNote: dto.note ?? null,
      },
    });

    const order = await this.prisma.order.findUniqueOrThrow({
      where: { id: item.orderId },
      include: { items: { include: { extras: true, comboSlots: { include: { options: { include: { extras: true } } } } } } },
    });
    await this.events.orderChanged(order, 'ORDER_ITEM_CANCEL_REQUESTED', {
      ...order,
      ...changedItem(item),
    });
    this.events.kitchenQueueChanged(ctx.branchId, item.orderId);
    return order;
  }

  /// Rolls each item's kitchenStatus up into the parent order's orderStatus
  /// — first item to start cooking flips the order to COOKING; once every
  /// non-cancelled item is READY, the order flips to READY.
  async syncOrderStatusFromItems(orderId: string) {
    const order = await this.prisma.order.findUniqueOrThrow({
      where: { id: orderId },
      include: { items: true },
    });
    // A paid takeaway is CLOSED while its food is still being cooked, and the
    // kitchen goes on cooking it — so the roll-up has to run for a closed
    // order too. What it must not do is move the status: a bill that is paid
    // stays paid, and there is only one status field to say so.
    const paidWhileCooking = order.orderStatus === 'CLOSED';
    // Счёт уже закрыт, а повар только теперь дожал строку: передавать её
    // некому — гость расплатился и ушёл. Построчно, а не всем заказом сразу:
    // готовое уходит с раздачи по мере готовности, а то, что ещё в сотейнике,
    // остаётся (см. handOverSettledItems).
    if (paidWhileCooking) await this.handOverSettledItems(orderId);
    // SERVED is in the list because a table that has had everything it
    // ordered is exactly the table that orders again. A dish added to a
    // served order has to pull the order back out of SERVED, or the floor
    // reads it as done while a coffee is still being made.
    if (
      !paidWhileCooking &&
      !['SENT_TO_KITCHEN', 'COOKING', 'READY', 'SERVED'].includes(
        order.orderStatus,
      )
    ) {
      return;
    }

    // Only the lines the kitchen has actually been handed. A dish a guest
    // added to an open order is not the kitchen's until a waiter accepts it,
    // so it must neither hold the order back from READY nor drag it out of it.
    const active = order.items.filter(
      (i) => i.kitchenStatus !== 'CANCELLED' && i.lockedAt !== null,
    );
    if (active.length === 0) return;

    const allReady = active.every((i) => i.kitchenStatus === 'READY');
    const anyCooking = active.some((i) => i.kitchenStatus === 'COOKING' || i.kitchenStatus === 'READY');

    if (allReady) {
      // An order already handed over stays handed over. Every line being
      // cooked is true of a served order too, and without this the roll-up
      // would walk it back to READY the next time anything touched it.
      if (
        order.orderStatus === 'SERVED' &&
        active.every((i) => i.served)
      ) {
        return;
      }
      // Stamped when the order *becomes* ready, which can happen twice: a
      // dish added to a ready order takes it out of ready, and finishing that
      // dish puts it back. The guest waited until the last one was up, so the
      // later time is the true one.
      if (order.orderStatus !== 'READY' || order.readyAt === null) {
        await this.prisma.order.update({
          where: { id: orderId },
          data: {
            readyAt: new Date(),
            ...(paidWhileCooking ? {} : { orderStatus: 'READY' as const }),
          },
        });
      }
      return;
    }

    if (paidWhileCooking) return;

    // Something on this order is not done. That includes a dish added after
    // the order was already READY: the order used to stay ready with an
    // unmade dish on it, which told the floor the food was up when it was not.
    const next = anyCooking ? 'COOKING' : 'SENT_TO_KITCHEN';
    if (order.orderStatus !== next) {
      await this.prisma.order.update({
        where: { id: orderId },
        data: { orderStatus: next },
      });
    }
  }

  // ---------------------------------------------------------------------
  // Заказ, который закончился не на кухне
  // ---------------------------------------------------------------------

  /// Закрытый и оплаченный заказ забирать с кухни некому.
  ///
  /// Кухня идёт за блюдами, а не за счётом (карточка #73): тикет снимает
  /// передача, а не деньги — иначе оплаченный на кассе навынос исчезал бы с
  /// экрана, пока еда ещё в сотейнике. Но у того же правила была обратная
  /// сторона: готовое блюдо закрытого заказа висело на раздаче до конца
  /// суток. Гость расплатился и ушёл, нажать «подал» уже некому. Кристалл,
  /// заказ №5 от 8 декабря: два блюда провисели сутки как приготовленные.
  ///
  /// Поэтому у закрытого заказа готовая строка считается переданной сразу, а
  /// та, что ещё готовится, остаётся на раздаче — повар еду из сотейника не
  /// теряет. Когда он её закончит, это же правило снимет и её (вызов из
  /// [syncOrderStatusFromItems]), и тикет уйдёт с раздачи в «Готово» сам:
  /// экран «Готово» читает как раз `servedAt`.
  ///
  /// Возврата нет и быть не может: отданное блюдо закрытого заказа — это и
  /// есть переданное. Если повар переставит строку назад в COOKING,
  /// [updateItemStatus] снимет и `served`, и `servedAt` заказа.
  async handOverSettledItems(
    orderId: string,
    db: Prisma.TransactionClient = this.prisma,
  ): Promise<boolean> {
    const order = await db.order.findUnique({
      where: { id: orderId },
      include: { items: true },
    });
    if (!order || order.orderStatus !== 'CLOSED') return false;

    // Строки, за которые кухня ещё отвечает: не аннулированные в счёте и не
    // снятые поваром.
    const live = order.items.filter(
      (i) => i.cancelledAt === null && i.kitchenStatus !== 'CANCELLED',
    );
    if (live.length === 0) return false;

    const now = new Date();
    const handedOver = live.filter((i) => !i.served && i.kitchenStatus === 'READY');
    if (handedOver.length > 0) {
      await db.orderItem.updateMany({
        where: { id: { in: handedOver.map((i) => i.id) } },
        data: { served: true, servedAt: now },
      });
    }

    // Весь заказ передан — ставим штамп на сам заказ, тем же правилом, что и
    // syncServedFromItems: у закрытого заказа меняется только `servedAt`,
    // статус остаётся CLOSED. Оплаченный счёт остаётся оплаченным.
    const allHandedOver = live.every((i) => i.served || i.kitchenStatus === 'READY');
    if (allHandedOver && order.servedAt === null) {
      await db.order.update({ where: { id: orderId }, data: { servedAt: now } });
      return true;
    }
    return handedOver.length > 0;
  }

  /// Отменённый заказ — снять его строки с кухни.
  ///
  /// Сам тикет уходит с раздачи сразу: [onThePass] отменённые заказы не
  /// берёт. А кухонный статус строк оставался тем, каким был, навсегда:
  /// блюдо отменённого заказа числилось «готовится» или «приготовлено», и в
  /// отчёте по времени готовки выглядело как то, что кухня так и не доделала.
  /// Именно это и висело на экране кухни Кристалла.
  ///
  /// Трогается только кухонный статус — ровно то, что ставит повар, когда
  /// снимает блюдо сам. `cancelledAt` строки не ставится: это аннулирование
  /// позиции в счёте, со своими деньгами и складом, а отмену всего заказа
  /// записывает сам заказ (его `cancelledAt`, причина и журнал).
  async stopItemsForCancelledOrder(
    orderId: string,
    db: Prisma.TransactionClient = this.prisma,
  ): Promise<number> {
    const { count } = await db.orderItem.updateMany({
      where: {
        orderId,
        cancelledAt: null,
        kitchenStatus: { in: ['PENDING', 'COOKING', 'READY'] },
      },
      data: { kitchenStatus: 'CANCELLED' },
    });
    return count;
  }

  // ---------------------------------------------------------------------
  // Printing — called by OrdersService right after an order moves to
  // SENT_TO_KITCHEN. Non-blocking: a printer being offline never stops the
  // order transition, it just gets logged.
  // ---------------------------------------------------------------------

  /// Print the given items, grouped by the station each is routed to, and
  /// return the ids that actually made it out. The caller stamps those as
  /// printed; whatever is missing gets retried.
  ///
  /// Two cases count as "nothing to print" rather than a failure, or the order
  /// would sit in a retry loop forever: an item routed to no station at all
  /// (a drink the kitchen never sees), and a station with no printer
  /// configured. Both are logged.
  /// Sends a stop-cooking ticket for one line. Best effort, like every other
  /// print: a station with no printer, or one that is unplugged, must not stop
  /// a waiter from taking a dish off the order.
  async printCancelTicket(
    order: { orderNumber: number; tableId: string | null; orderType?: TicketOrderType },
    item: {
      kitchenStationId: string | null;
      /// The dish whose extra stations (card #176) are told as well.
      dishId?: string | null;
      nameSnapshot: string;
      quantity: number;
    },
    reason: string,
    note?: string | null,
  ): Promise<void> {
    if (!item.kitchenStationId) return;
    for (const stationId of await this.lineStations(item.kitchenStationId, item.dishId)) {
      await this.printCancelAt(stationId, order, item, reason, note);
    }
  }

  private async printCancelAt(
    stationId: string,
    order: { orderNumber: number; tableId: string | null; orderType?: TicketOrderType },
    item: { nameSnapshot: string; quantity: number },
    reason: string,
    note?: string | null,
  ): Promise<void> {
    const station = await this.prisma.kitchenStation.findUnique({
      where: { id: stationId },
    });
    // A screen station is told by its queue going quiet — the line simply
    // leaves it. Nothing to print, and nothing wrong. Так же и станция, у
    // которой сейчас открыт экран: тикета у неё на бумаге не было.
    if (station?.ticketMode === 'SCREEN') return;
    if (station && this.screenTakesPaper(station)) return;
    if (!station?.printerIp) {
      this.logger.warn(
        `Station "${station?.name ?? stationId}" has no printerIp — ` +
          `cancellation of "${item.nameSnapshot}" not printed`,
      );
      return;
    }

    const table = order.tableId
      ? await this.prisma.diningTable.findUnique({
          where: { id: order.tableId },
          select: { name: true, hall: { select: { name: true } } },
        })
      : null;
    // Two rooms may each have a table 1, so the paper has to say which room —
    // and a one-room cafe is spared its only hall's name on every slip.
    const where = table
      ? (await this.hasSeveralHalls(station.branchId))
        ? `${table.hall.name} / ${table.name}`
        : table.name
      : undefined;

    const result = await this.printOrQueue(station, buildCancelTicket({
        paperWidth: station.paperWidth,
        stationName: station.name,
        orderNumber: order.orderNumber,
        lang: this.langOf(station),
        tableLabel: where,
        orderType: order.orderType,
        itemName: named(item, this.langOf(station)),
        quantity: item.quantity,
        reason,
        note,
      }), `Cancellation #${order.orderNumber} «${item.nameSnapshot}»`,
    );
    if (!result.success) {
      this.logger.error(
        `Cancellation for "${item.nameSnapshot}" did not reach ${station.name}: ${result.error}`,
      );
    }
  }

  /// Стоп-тикет на заказ, снятый целиком.
  ///
  /// До сих пор отмена заказа кухне не печаталась вовсе: стоп-тикет выходил
  /// только на одну строку (официант снял блюдо), а заказ, отменённый с кассы,
  /// просто исчезал с экрана — повар с бумагой в руках продолжал готовить.
  ///
  /// Каждой станции — её доля заказа, разведённая тем же правилом, что и
  /// исходный тикет ([routeToStations]: комбо по слотам, строка без станции —
  /// на единственную станцию). Станция-экран бумаги не получает: она видит
  /// отмену на планшете. Печать, как и всякая другая, без гарантии: выключенный
  /// принтер не должен мешать отменить заказ.
  ///
  /// Возвращает, сколько стоп-тикетов вышло — для лога и для тестов.
  async printOrderCancelTickets(
    order: {
      orderNumber: number;
      tableId: string | null;
      branchId: string;
      orderType?: TicketOrderType;
    },
    items: TicketItem[],
    reason: string,
  ): Promise<number> {
    if (items.length === 0) return 0;
    const jobs = await this.routeToStations(order.branchId, items);
    if (jobs.size === 0) return 0;

    const byStation = new Map<string, StationJob[]>();
    for (const [, destinations] of jobs) {
      for (const [stationId, job] of destinations) {
        byStation.set(stationId, [...(byStation.get(stationId) ?? []), job]);
      }
    }

    const stations = await this.prisma.kitchenStation.findMany({
      where: { id: { in: [...byStation.keys()] } },
    });
    const table = order.tableId
      ? await this.prisma.diningTable.findUnique({
          where: { id: order.tableId },
          select: { name: true, hall: { select: { name: true } } },
        })
      : null;
    const where = table
      ? (await this.hasSeveralHalls(order.branchId))
        ? `${table.hall.name} / ${table.name}`
        : table.name
      : undefined;

    let printed = 0;
    for (const station of stations) {
      if (station.ticketMode === 'SCREEN' || this.screenTakesPaper(station)) continue;
      if (!station.printerIp) {
        this.logger.warn(
          `Station "${station.name}" has no printerIp — ` +
            `cancellation of order #${order.orderNumber} not printed`,
        );
        continue;
      }
      const lang = this.langOf(station);
      const result = await this.printOrQueue(
        station,
        buildOrderCancelTicket({
          paperWidth: station.paperWidth,
          stationName: station.name,
          orderNumber: order.orderNumber,
          lang,
          tableLabel: where,
          orderType: order.orderType,
          items: (byStation.get(station.id) ?? []).flatMap((job) =>
            this.kitchenLinesFor(job, lang),
          ),
          reason,
        }), `Order #${order.orderNumber} cancelled`,
      );
      if (result.success) {
        printed += 1;
      } else {
        this.logger.error(
          `Cancellation of order #${order.orderNumber} did not reach ${station.name}: ${result.error}`,
        );
      }
    }
    return printed;
  }

  /// Reprints one line at a station because it changed after the original
  /// ticket went out. Best effort, like every other print.
  async printAmendTicket(
    order: { orderNumber: number; tableId: string | null; orderType?: TicketOrderType },
    before: {
      kitchenStationId: string | null;
      /// The dish whose extra stations (card #176) get the change as well.
      dishId?: string | null;
      quantity: number;
    } & Partial<AmendedLine>,
    after: AmendedLine,
  ): Promise<void> {
    if (!before.kitchenStationId) return;
    for (const stationId of await this.lineStations(before.kitchenStationId, before.dishId)) {
      await this.printAmendAt(stationId, order, before, after);
    }
  }

  private async printAmendAt(
    stationId: string,
    order: { orderNumber: number; tableId: string | null; orderType?: TicketOrderType },
    before: { quantity: number } & Partial<AmendedLine>,
    after: AmendedLine,
  ): Promise<void> {
    const station = await this.prisma.kitchenStation.findUnique({
      where: { id: stationId },
    });
    // As with a cancellation: a screen station sees the new quantity the next
    // time it reads its queue.
    if (station?.ticketMode === 'SCREEN') return;
    if (station && this.screenTakesPaper(station)) return;
    if (!station?.printerIp) {
      this.logger.warn(
        `Station "${station?.name ?? stationId}" has no printerIp — ` +
          `change to "${after.nameSnapshot}" not printed`,
      );
      return;
    }

    const table = order.tableId
      ? await this.prisma.diningTable.findUnique({
          where: { id: order.tableId },
          select: { name: true, hall: { select: { name: true } } },
        })
      : null;
    // Two rooms may each have a table 1, so the paper has to say which room —
    // and a one-room cafe is spared its only hall's name on every slip.
    const where = table
      ? (await this.hasSeveralHalls(station.branchId))
        ? `${table.hall.name} / ${table.name}`
        : table.name
      : undefined;

    const lang = this.langOf(station);
    const result = await this.printOrQueue(station, buildAmendTicket({
        paperWidth: station.paperWidth,
        stationName: station.name,
        orderNumber: order.orderNumber,
        lang,
        tableLabel: where,
        orderType: order.orderType,
        itemName: withPortion(named(after, lang), after, lang),
        wasQuantity: before.quantity,
        nowQuantity: after.quantity,
        details: amendDetails(after, lang),
        note: after.note,
        // Строка такой, какой её видел повар (Lounge, 10 Dec 2026): на тикете
        // «было» и «стало» целиком и что именно поменялось.
        was: before.nameSnapshot
          ? {
              name: withPortion(named(before as NameSlot, lang), before, lang),
              quantity: before.quantity,
              details: amendDetails({ extras: before.extras ?? [], comboSlots: before.comboSlots ?? [] }, lang),
              note: before.note ?? null,
            }
          : undefined,
        portion: {
          was: before.nameSnapshot ? withPortionName(before, lang) : withPortionName(after, lang),
          now: withPortionName(after, lang),
        },
      }), `Change #${order.orderNumber} «${after.nameSnapshot}»`,
    );
    if (!result.success) {
      this.logger.error(
        `Change to "${after.nameSnapshot}" did not reach ${station.name}: ${result.error}`,
      );
    }
  }

  /// The station that items with no station of their own fall back to. A
  /// kitchen with a single active station has one obvious destination — send
  /// everything there, which is what most cafes have and expect. With none or
  /// several active stations there is nothing to guess, so those items stay
  /// unrouted rather than print somewhere arbitrary.
  /// The stations one line prints at: the one stamped on it, then the extra
  /// stations of its dish (card #176), each once.
  private async lineStations(primaryId: string, dishId?: string | null): Promise<string[]> {
    const primary = await this.prisma.kitchenStation.findUnique({
      where: { id: primaryId },
      select: { branchId: true },
    });
    if (!primary) return [primaryId];
    const extras = dishId
      ? ((await this.extraStationsOf(primary.branchId, [dishId])).get(dishId) ?? [])
      : [];
    const bars = await this.barStationIds(primary.branchId);
    const pass = bars.has(primaryId) ? [] : await this.passStationIds(primary.branchId);
    return [...new Set([primaryId, ...extras, ...pass])];
  }

  /// Столы раздачи филиала: включённые станции с флагом «все блюда».
  ///
  /// Раздача получает каждую строку заказа вдобавок к станции, которая её
  /// готовит — там заказ собирают целиком. Строка у неё «чужая» (shared):
  /// на планшете раздачи только для просмотра, готовность ставит повар.
  private async passStationIds(branchId: string): Promise<string[]> {
    const rows = await this.prisma.kitchenStation.findMany({
      where: { branchId, isActive: true, printsAll: true },
      select: { id: true },
      orderBy: { name: 'asc' },
    });
    return rows.map((r) => r.id);
  }

  /// Бары филиала. Бар отдаёт напитки сам — официант забирает их у стойки, —
  /// поэтому строка, которую готовит только бар, на раздачу не печатается.
  /// (Lounge Bar, 6 дек 2026.)
  private async barStationIds(branchId: string): Promise<Set<string>> {
    const rows = await this.prisma.kitchenStation.findMany({
      where: { branchId, isBar: true },
      select: { id: true },
    });
    return new Set(rows.map((r) => r.id));
  }

  /// The extra stations of these dishes (card #176), by dish.
  ///
  /// Only stations that still exist and are switched on: a link has no
  /// foreign key (it is synced, and may arrive before the station it names),
  /// so one pointing at a station that is gone is simply not a destination.
  private async extraStationsOf(
    branchId: string,
    dishIds: string[],
  ): Promise<Map<string, string[]>> {
    const out = new Map<string, string[]>();
    const ids = [...new Set(dishIds.filter(Boolean))];
    if (ids.length === 0) return out;
    const links = await this.prisma.dishKitchenStation.findMany({
      where: { branchId, dishId: { in: ids } },
      select: { dishId: true, kitchenStationId: true },
      orderBy: { createdAt: 'asc' },
    });
    if (links.length === 0) return out;
    const live = new Set(
      (
        await this.prisma.kitchenStation.findMany({
          where: {
            branchId,
            isActive: true,
            id: { in: [...new Set(links.map((l) => l.kitchenStationId))] },
          },
          select: { id: true },
        })
      ).map((s) => s.id),
    );
    for (const link of links) {
      if (!live.has(link.kitchenStationId)) continue;
      out.set(link.dishId, [...(out.get(link.dishId) ?? []), link.kitchenStationId]);
    }
    return out;
  }

  private async soleActiveStationId(branchId: string): Promise<string | null> {
    // A pass is not a kitchen: one kitchen and a pass is still a cafe whose
    // unrouted dishes have one obvious home. The pass gets them anyway.
    const active = await this.prisma.kitchenStation.findMany({
      where: { branchId, isActive: true, printsAll: false },
      select: { id: true },
      take: 2,
    });
    return active.length === 1 ? active[0].id : null;
  }

/// Чек курьеру для заказа доставки — один раз, когда заказ впервые уходит
  /// на кухню (принят онлайн или оператор оформил его по телефону).
  ///
  /// На принтер чеков филиала: он стоит у кассы, где курьер забирает пакет.
  /// Никогда не мешает кухне — ошибка только в лог, и следующий проход
  /// печати попробует снова.
  async printCourierSlip(orderId: string): Promise<void> {
    const dayAgo = Date.now() - 24 * 60 * 60 * 1000;
    for (const [id, at] of this.courierSlipAt) if (at < dayAgo) this.courierSlipAt.delete(id);
    if (this.courierSlipAt.has(orderId)) return;
    // Claimed before anything is awaited: two passes over one order at once
    // must not both print. Released on every way out that printed nothing.
    this.courierSlipAt.set(orderId, Date.now());
    try {
      if (!(await this.printCourierSlipNow(orderId))) this.courierSlipAt.delete(orderId);
    } catch (err) {
      this.courierSlipAt.delete(orderId);
      throw err;
    }
  }

  /// True when the slip came out, or when there is nothing to print and
  /// never will be (not a delivery). False to try again on the next pass.
  private async printCourierSlipNow(orderId: string): Promise<boolean> {

    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: {
        items: {
          where: { cancelledAt: null },
          include: { extras: true, comboSlots: { include: { options: true } } },
          orderBy: { createdAt: 'asc' },
        },
      },
    });
    if (!order || order.orderType !== 'DELIVERY') return true;
    if (order.items.length === 0) return false;
    const printer = await courierTarget(this.prisma, order.branchId);
    if (!printer) {
      this.logger.warn(`Courier slip for order #${order.orderNumber}: no receipt printer`);
      return false;
    }

    const lang = this.langOf({ language: printer.language });
    // «В ресторан» — what the courier hands over: the whole total where the
    // delivery fee is the cafe's (the order's choice, else its branch's).
    const feeToCafe = await orderFeeToCafe(this.prisma, order);
    const slip = buildCourierTicket({
      orderNumber: order.orderNumber,
      lang,
      customerName: order.customerName,
      customerPhone: order.customerPhone,
      deliveryAddress: addressWithRegion(order),
      orderNote: order.note,
      items: order.items.map((i) => ({
        name: withPortion(named(i, lang), i, lang),
        quantity: i.quantity,
        details: [
          ...i.extras.map((e) => `+ ${e.nameSnapshot}`),
          ...i.comboSlots.flatMap((sl) => sl.options.map((o) => `${sl.nameSnapshot}: ${o.nameSnapshot}`)),
        ],
      })),
      total: order.total.toFixed(2),
      deliveryFee: order.deliveryFee.toFixed(2),
      toRestaurant: (() => {
        const due = courierDue(order, feeToCafe);
        return due != null && due.gt(0) ? due.toFixed(2) : null;
      })(),
      currency: 'TMT',
      paid: order.paidAt != null,
      paymentMethod: order.paymentMethod,
      paperWidth: printer.paperWidth,
    });
    const result = await sendTicket(printer.ip, printer.port, slip, undefined, printer.model);
    if (result.success) {
      this.logger.log(`Courier slip for order #${order.orderNumber} printed`);
      return true;
    }
    this.logger.warn(`Courier slip for order #${order.orderNumber} not printed: ${result.error}`);
    return false;
  }

  async printTicketsFor(
    order: {
      id: string;
      orderNumber: number;
      tableId: string | null;
      branchId: string;
      /// Hall, counter or courier — printed on the ticket so the pass knows
      /// where the plate is going before it looks for a table number.
      orderType?: TicketOrderType;
      /// What the guest asked for about the order as a whole. It reached the
      /// bill and never the kitchen, which is the one place that acts on it.
      note?: string | null;
    },
    items: TicketItem[],
  ): Promise<string[]> {
    if (items.length === 0) return [];

    const jobs = await this.routeToStations(order.branchId, items);

    const unrouted = items.filter((i) => !jobs.has(i.id));
    if (unrouted.length > 0) {
      this.logger.log(
        `Order #${order.orderNumber}: ${unrouted.length} item(s) route to no station — nothing to print`,
      );
    }
    const printedIds = unrouted.map((i) => i.id);
    if (jobs.size === 0) return printedIds;

    // A combo goes to every station that makes part of it, so an item is only
    // printed once all of its stations have had their sheet.
    const delivered = new Map<string, number>();
    const byStation = new Map<string, StationJob[]>();
    this.forgetOldTicketSends();
    for (const [itemId, destinations] of jobs) {
      const sentTo = this.ticketSentTo.get(itemId)?.stations;
      for (const [stationId, job] of destinations) {
        // Already on this station's paper from an earlier try: count it, do
        // not print it again.
        if (sentTo?.has(stationId)) {
          delivered.set(itemId, (delivered.get(itemId) ?? 0) + 1);
          continue;
        }
        const list = byStation.get(stationId) ?? [];
        list.push(job);
        byStation.set(stationId, list);
      }
    }
    if (byStation.size === 0) {
      const done = [...jobs.keys()].filter(
        (id) => (delivered.get(id) ?? 0) === jobs.get(id)!.size,
      );
      for (const id of done) this.ticketSentTo.delete(id);
      return [...printedIds, ...done];
    }

    const stations = await this.prisma.kitchenStation.findMany({
      where: { id: { in: [...byStation.keys()] } },
    });
    const table = order.tableId
      ? await this.prisma.diningTable.findUnique({
          where: { id: order.tableId },
          select: { name: true, hall: { select: { name: true } } },
        })
      : null;
    // Two rooms may each have a table 1, so the paper has to say which room —
    // and a one-room cafe is spared its only hall's name on every slip.
    const where = table
      ? (await this.hasSeveralHalls(order.branchId))
        ? `${table.hall.name} / ${table.name}`
        : table.name
      : undefined;

    for (const station of stations) {
      const stationJobs = byStation.get(station.id) ?? [];
      const succeed = () => {
        for (const job of stationJobs) {
          delivered.set(job.item.id, (delivered.get(job.item.id) ?? 0) + 1);
          const entry = this.ticketSentTo.get(job.item.id) ?? { stations: new Set<string>(), at: Date.now() };
          entry.stations.add(station.id);
          this.ticketSentTo.set(job.item.id, entry);
        }
      };

      if (station.ticketMode === 'SCREEN') {
        // This station reads its tickets off a tablet. The work is already on
        // the screen — the queue is built from the order itself — so there is
        // nothing to send and nothing to wait for.
        this.logger.log(
          `Station "${station.name}" is on screen — ${stationJobs.length} item(s) shown, not printed`,
        );
        succeed();
        continue;
      }

      if (this.screenTakesPaper(station)) {
        // У станции открыт экран кухни: повар видит заказ там, бумага выйдет
        // после «готово» чеком подачи. Строки запоминаются — если экран
        // пропадёт раньше, чем их возьмут, они уйдут на бумагу.
        this.logger.log(
          `Station "${station.name}" has a live screen — ${stationJobs.length} item(s) shown, not printed`,
        );
        this.hold(station.id, stationJobs.map((job) => job.item.id));
        succeed();
        continue;
      }

      if (!station.printerIp) {
        // Counted as delivered on purpose. A station with no printer means
        // there is nowhere for this ticket to go, and holding the order back
        // would put a cafe that has not wired a printer yet into a retry loop
        // that alarms the cashier for ever. The misconfiguration belongs on
        // the printers screen, which flags a station that has dishes but no
        // address — not in the middle of service.
        this.logger.warn(
          `Station "${station.name}" has no printerIp — ${stationJobs.length} item(s) not printed`,
        );
        succeed();
        continue;
      }

      const lang = this.langOf(station);
      const ticket = buildTicket({
        paperWidth: station.paperWidth,
        stationName: station.name,
        orderNumber: order.orderNumber,
        lang,
        tableLabel: where,
        orderType: order.orderType,
        orderNote: order.note,
        items: stationJobs.flatMap((job) => this.kitchenLinesFor(job, lang)),
      });

      // A printer with no paper still accepts the bytes and answers "sent",
      // so writing blind would mark an order printed that never came out.
      // Ask first, and let a stopped printer fail into the retry loop.
      const status = await probeStatus(station.printerIp, station.printerPort);
      const fault = blockingFault(status);
      if (fault) {
        this.logger.warn(
          `Order #${order.orderNumber} to "${station.name}" not printed: ${fault}`,
        );
        continue;
      }
      if (status.paperLow) {
        this.logger.warn(`Station "${station.name}" is running low on paper`);
      }

      const result = await this.printTo(station, ticket);
      if (result.success) {
        this.logger.log(
          `Printed ${stationJobs.length} item(s) of order #${order.orderNumber} to "${station.name}"`,
        );
        succeed();
      } else {
        this.logger.warn(
          `Order #${order.orderNumber} to "${station.name}" failed: ${result.error}`,
        );
      }
    }

    for (const [itemId, destinations] of jobs) {
      if ((delivered.get(itemId) ?? 0) === destinations.size) {
        printedIds.push(itemId);
        this.ticketSentTo.delete(itemId);
      }
    }
    return printedIds;
  }

  /// A line whose last station never came back (the printer stayed dead, the
  /// order was cancelled) would otherwise stay in [ticketSentTo] for ever.
  private forgetOldTicketSends(): void {
    const cutoff = Date.now() - 12 * 60 * 60 * 1000;
    for (const [itemId, entry] of this.ticketSentTo) {
      if (entry.at < cutoff) this.ticketSentTo.delete(itemId);
    }
  }

  /// What one station is told to make, as lines a cook reads.
  ///
  /// A dish is itself. A combo is not: the cook makes the cheeseburger, not
  /// the business lunch, so each chosen dish gets the big line and the combo
  /// it belongs to goes underneath in small — enough to know it plates with
  /// something another station is making. Only this station's slots appear;
  /// printing the whole combo everywhere has two stations making the same
  /// thing.
  private kitchenLinesFor(job: StationJob, lang: TicketLang): KitchenLine[] {
    const extras = job.item.extras.map((e) => `+ ${named(e, lang)}`);

    if (job.slots.length === 0) {
      return [
        {
          // The size goes on the big line, not in the small print: it is what
          // the cook has to get right, the same as the dish itself.
          name: withPortion(named(job.item, lang), job.item, lang),
          quantity: job.item.quantity,
          note: job.item.note,
          details: extras,
        },
      ];
    }

    const comboName = named(job.item, lang);
    const lines: KitchenLine[] = [];
    for (const slot of job.slots) {
      // The same dish picked twice in one slot is two rows; a cook wants one
      // line saying two.
      const counts = new Map<string, number>();
      const chosen = new Map<string, typeof slot.options>();
      for (const option of slot.options) {
        const name = named(option, lang);
        counts.set(name, (counts.get(name) ?? 0) + 1);
        chosen.set(name, [...(chosen.get(name) ?? []), option]);
      }
      for (const [name, count] of counts) {
        lines.push({
          name,
          quantity: job.item.quantity * count,
          context: `${comboName} - ${named(slot, lang)}`,
          details: chosen
            .get(name)!
            .flatMap((o) => o.extras ?? [])
            .map((e) => `+ ${named(e, lang)}`),
          // The note is the combo's, so it goes on the first line of it here
          // rather than repeating under every dish.
          note: lines.length === 0 ? job.item.note : null,
        });
      }
    }
    // Extras belong to the combo as a whole; they ride on its first line.
    if (extras.length > 0 && lines.length > 0) lines[0].details.push(...extras);
    return lines;
  }

  /// Works out which station — or stations — each item belongs to.
  ///
  /// A dish has a station of its own. A combo has none: it is a bundle of
  /// dishes that may be made in different places, so it is split by the
  /// station of the dish chosen in each slot, and the bar gets a sheet with
  /// the drink while the grill gets one with the main. Items that resolve
  /// nowhere are left out of the map entirely — the caller treats those as
  /// nothing to print.
  private async routeToStations(
    branchId: string,
    items: TicketItem[],
  ): Promise<Map<string, Map<string, StationJob>>> {
    const dishIds = [
      ...new Set(
        [
          // A plain line's own dish, for the lines that were never stamped.
          ...items.filter((i) => i.comboSlots.length === 0).map((i) => i.dishId),
          // A combo has no station of its own; the dish chosen in each slot
          // decides where that slot is made.
          ...items.flatMap((i) =>
            i.comboSlots.flatMap((s) => s.options.map((o) => o.dishId)),
          ),
        ].filter(Boolean),
      ),
    ] as string[];
    const stationOfDish = new Map<string, string>();
    if (dishIds.length > 0) {
      const dishes = await this.prisma.dish.findMany({
        where: { id: { in: dishIds } },
        select: { id: true, kitchenStationId: true },
      });
      for (const dish of dishes) stationOfDish.set(dish.id, dish.kitchenStationId);
    }
    // Where else each dish prints (card #176). A line keeps its main station
    // and is sent whole to each of these as well.
    const extrasOf = await this.extraStationsOf(branchId, dishIds);
    const passIds = await this.passStationIds(branchId);
    const barIds = await this.barStationIds(branchId);

    // Anything still without a home falls back to the sole active station.
    // Computed, not written back — the fallback is a routing decision for this
    // print, not a change to the order.
    const needsFallback = items.some(
      (i) =>
        i.comboSlots.length === 0 &&
        !i.kitchenStationId &&
        !(i.dishId && stationOfDish.get(i.dishId)),
    );
    const fallback = needsFallback ? await this.soleActiveStationId(branchId) : null;

    const routed = new Map<string, Map<string, StationJob>>();
    for (const item of items) {
      const destinations = new Map<string, StationJob>();

      if (item.comboSlots.length === 0) {
        // The station stamped on the line, then the dish's own.
        //
        // A line reaches this box unstamped when the order was not written
        // here: an order placed on the website is built by the remote, which
        // snapshots the name, the price and the portion but not the station.
        // Those lines used to route nowhere and were dropped — and with every
        // line of a delivery dropped, the whole ticket left the kitchen
        // screen, so an accepted delivery was never cooked.
        const stationId =
          item.kitchenStationId ??
          (item.dishId ? stationOfDish.get(item.dishId) : null) ??
          fallback;
        if (stationId) {
          destinations.set(stationId, { item, slots: [] });
          for (const extra of item.dishId ? (extrasOf.get(item.dishId) ?? []) : []) {
            if (!destinations.has(extra)) {
              destinations.set(extra, { item, slots: [], shared: true });
            }
          }
        }
      } else {
        // Slots whose dish is unknown — the dish was deleted since — ride
        // along with the station taking the most of this combo, so a line is
        // never quietly dropped off every sheet.
        const orphans: TicketComboSlot[] = [];
        for (const slot of item.comboSlots) {
          const stationId = slot.options
            .map((o) => (o.dishId ? stationOfDish.get(o.dishId) : undefined))
            .find(Boolean);
          if (!stationId) {
            orphans.push(slot);
            continue;
          }
          const job = destinations.get(stationId) ?? { item, slots: [] };
          job.slots.push(slot);
          destinations.set(stationId, job);
        }

        if (orphans.length > 0) {
          const primary =
            [...destinations.values()].sort((a, b) => b.slots.length - a.slots.length)[0] ??
            (item.kitchenStationId || fallback
              ? { item, slots: [] as TicketComboSlot[] }
              : null);
          if (primary) {
            primary.slots.push(...orphans);
            if (destinations.size === 0) {
              destinations.set((item.kitchenStationId ?? fallback)!, primary);
            }
          }
        }

        // A slot's dish may print at more stations than its main one (card
        // #176): each of them gets that slot too. A station already making
        // part of this combo adds the slot to its own sheet.
        for (const slot of item.comboSlots) {
          const extras = [
            ...new Set(
              slot.options.flatMap((o) => (o.dishId ? (extrasOf.get(o.dishId) ?? []) : [])),
            ),
          ];
          for (const extra of extras) {
            const job = destinations.get(extra) ?? { item, slots: [], shared: true };
            if (!job.slots.includes(slot)) job.slots.push(slot);
            destinations.set(extra, job);
          }
        }
      }

      // The pass takes every line that goes to the kitchen at all — a bottle
      // of water routed nowhere stays off it too, as it is off every sheet.
      // Except a line only the bar makes: the bar hands drinks over itself.
      const cooks = [...destinations].filter(([, job]) => !job.shared).map(([id]) => id);
      const barOnly = cooks.length > 0 && cooks.every((id) => barIds.has(id));
      if (destinations.size > 0) {
        for (const pass of barOnly ? [] : passIds) {
          if (!destinations.has(pass)) {
            destinations.set(pass, { item, slots: [...item.comboSlots], shared: true, pass: true });
          }
        }
        routed.set(item.id, destinations);
      }
    }
    return routed;
  }

  /// Fills in the Russian and Turkmen names a line arrived without, from the
  /// menu as it is now. Only in memory, only for the paper.
  ///
  /// The remote server wrote just the English name on website and booking
  /// orders until 6 Dec 2026, and a ticket falls back to that name when the
  /// printer's language has none — a Lounge Bar preorder came out in English.
  /// Orders already on their way, and any remote not yet updated, still
  /// carry no translation; the dish they point at does.
  async fillMissingNames(items: NamedLine[]): Promise<void> {
    type Named = { nameSnapshot: string; nameRuSnapshot?: string | null; nameTmSnapshot?: string | null };
    const missing = (n: Named) => !n.nameRuSnapshot?.trim() || !n.nameTmSnapshot?.trim();
    const fill = (n: Named, src?: { nameRu: string | null; nameTm: string | null }) => {
      if (!src) return;
      if (!n.nameRuSnapshot?.trim() && src.nameRu?.trim()) n.nameRuSnapshot = src.nameRu;
      if (!n.nameTmSnapshot?.trim() && src.nameTm?.trim()) n.nameTmSnapshot = src.nameTm;
    };

    const dishIds = new Set<string>();
    const comboIds = new Set<string>();
    const extraIds = new Set<string>();
    const slotIds = new Set<string>();
    for (const i of items) {
      if (missing(i) && i.dishId) dishIds.add(i.dishId);
      if (missing(i) && i.comboId) comboIds.add(i.comboId);
      for (const e of i.extras ?? []) if (missing(e) && e.extraId) extraIds.add(e.extraId);
      for (const sl of i.comboSlots ?? []) {
        if (missing(sl) && sl.comboSlotId) slotIds.add(sl.comboSlotId);
        for (const o of sl.options ?? []) {
          if (missing(o) && o.dishId) dishIds.add(o.dishId);
          for (const e of o.extras ?? []) if (missing(e) && e.extraId) extraIds.add(e.extraId);
        }
      }
    }
    if (!dishIds.size && !comboIds.size && !extraIds.size && !slotIds.size) return;

    const pick = { id: true, nameRu: true, nameTm: true } as const;
    const [dishes, combos, extras, slots] = await Promise.all([
      dishIds.size ? this.prisma.dish.findMany({ where: { id: { in: [...dishIds] } }, select: pick }) : [],
      comboIds.size ? this.prisma.combo.findMany({ where: { id: { in: [...comboIds] } }, select: pick }) : [],
      extraIds.size ? this.prisma.extra.findMany({ where: { id: { in: [...extraIds] } }, select: pick }) : [],
      slotIds.size ? this.prisma.comboSlot.findMany({ where: { id: { in: [...slotIds] } }, select: pick }) : [],
    ]);
    const byId = <T extends { id: string }>(rows: T[]) => new Map(rows.map((r) => [r.id, r]));
    const dish = byId(dishes);
    const combo = byId(combos);
    const extra = byId(extras);
    const slot = byId(slots);

    for (const i of items) {
      if (i.dishId) fill(i, dish.get(i.dishId));
      if (i.comboId) fill(i, combo.get(i.comboId));
      for (const e of i.extras ?? []) if (e.extraId) fill(e, extra.get(e.extraId));
      for (const sl of i.comboSlots ?? []) {
        if (sl.comboSlotId) fill(sl, slot.get(sl.comboSlotId));
        for (const o of sl.options ?? []) {
          if (o.dishId) fill(o, dish.get(o.dishId));
          for (const e of o.extras ?? []) if (e.extraId) fill(e, extra.get(e.extraId));
        }
      }
    }
  }

  async printOrderTickets(order: OrderWithItems): Promise<void> {
    if (order.orderType === 'DELIVERY') {
      this.printCourierSlip(order.id).catch(() => undefined);
    }
    const fallbackStationId = order.items.some((i) => !i.kitchenStationId)
      ? await this.soleActiveStationId(order.branchId)
      : null;
    const stationOf = (i: { kitchenStationId: string | null }) => i.kitchenStationId ?? fallbackStationId;

    // Each line goes to its own station and to its dish's extra ones (#176).
    const extrasOf = await this.extraStationsOf(
      order.branchId,
      order.items.map((i) => i.dishId ?? '').filter(Boolean),
    );
    const passIds = await this.passStationIds(order.branchId);
    const barIds = await this.barStationIds(order.branchId);
    const stationsOf = (i: { kitchenStationId: string | null; dishId?: string | null }) => {
      const own = stationOf(i);
      if (!own) return [];
      const pass = barIds.has(own) ? [] : passIds;
      return [...new Set([own, ...(i.dishId ? (extrasOf.get(i.dishId) ?? []) : []), ...pass])];
    };

    const stationIds = [...new Set(order.items.flatMap(stationsOf))];
    if (stationIds.length === 0) {
      this.logger.warn(`Order #${order.orderNumber} has no station-routed items — nothing to print`);
      return;
    }

    const stations = await this.prisma.kitchenStation.findMany({ where: { id: { in: stationIds } } });
    const table = order.tableId
      ? await this.prisma.diningTable.findUnique({
          where: { id: order.tableId },
          select: { name: true, hall: { select: { name: true } } },
        })
      : null;
    // Two rooms may each have a table 1, so the paper has to say which room —
    // and a one-room cafe is spared its only hall's name on every slip.
    const where = table
      ? (await this.hasSeveralHalls(order.branchId))
        ? `${table.hall.name} / ${table.name}`
        : table.name
      : undefined;

    for (const station of stations) {
      const items = order.items.filter((i) => stationsOf(i).includes(station.id));
      const lang = this.langOf(station);
      const ticket = buildTicket({
        paperWidth: station.paperWidth,
        stationName: station.name,
        orderNumber: order.orderNumber,
        lang,
        tableLabel: where,
        orderType: order.orderType,
        items: items.map((i) => ({
          name: withPortion(named(i, lang), i, lang),
          quantity: i.quantity,
          note: i.note,
          details: [
            ...i.extras.map((e) => `+ ${e.nameSnapshot}`),
            ...i.comboSlots.flatMap((s) => s.options.map((o) => `${s.nameSnapshot}: ${o.nameSnapshot}`)),
          ],
        })),
      });

      // Экран вместо бумаги: станция «Экран» и станция с открытым экраном.
      if (station.ticketMode === 'SCREEN') continue;
      if (this.screenTakesPaper(station)) {
        this.hold(station.id, items.map((i) => i.id));
        continue;
      }
      if (!station.printerIp) {
        this.logger.warn(`Station "${station.name}" has no printerIp configured — skipping print`);
        continue;
      }
      const result = await this.printTo(station, ticket);
      if (result.success) {
        this.logger.log(`Printed order #${order.orderNumber} to "${station.name}"`);
      } else {
        this.logger.warn(`Failed to print order #${order.orderNumber} to "${station.name}": ${result.error}`);
      }
    }
  }
}

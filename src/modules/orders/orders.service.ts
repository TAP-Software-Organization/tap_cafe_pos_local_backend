import { ForbiddenException, HttpException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import dayjs from 'dayjs';
import timezonePlugin from 'dayjs/plugin/timezone';
import utcPlugin from 'dayjs/plugin/utc';
import { OrderStatus, Prisma, type ServiceCharge } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service';
import { httpFail } from '../../common/utils/http-fail';
import { NO_REGION, addressWithRegion, assertPhoneForCourier, branchRegions, parseRegions, regionOnOrder } from './delivery-region';
import { hasPermission } from '../../common/guards/permission.guard';
import { tradingDayStart } from './trading-day';
import { ORDER_STAFF, PAID_PART, ROLE_THEN_JOIN, paidJoins } from './waiter-share';
import { money, round2, sumMoney, ZERO } from '../../common/utils/money';
import { imageUrl } from '../../common/utils/image-url';
import { isBillable, orderItemStatus } from './order-item-status';
import { billDiscount } from './bill-discount-share';
import { AppliedService, priceOrder } from './order-pricing';
import { SetServiceChargesDto } from './dto/order-service-charge.dto';
import { QuoteOrderDto } from './dto/quote-order.dto';
import { SetBookingFeeDto } from './dto/booking-fee.dto';
import { SplitOrderDto } from './dto/split-order.dto';
import { MergeOrderDto } from './dto/merge-order.dto';
import { PublicQuoteDto } from './dto/public-quote.dto';
import {
  AppliedPromotion,
  computeAppliedPromotions,
  EnginePromotion,
  PromoLine,
  UnmetPromotion,
  unmetPromotions,
} from '../promotions/promotion-engine';
import { discountByLine, offersByLine } from '../promotions/line-discounts';
import { RequestContext } from '../../common/types/request-context';
import { AutoPrintService } from '../kitchen/auto-print.service';
import { ReceiptLogoService } from '../kitchen/receipt-logo.service';
import { billStaff } from './bill-staff';
import {
  branchTakesDeliveryFee,
  CourierDueSource,
  deliveryFeeToCafeOf,
  needsBranchFeeFlag,
  withCourierDue,
} from './courier-due';
import { PUBLIC_ORDER_CYCLE, publicOrderNumber } from '../../common/utils/public-order-number';
import { receiptTarget } from '../settings/receipt-printer-target';
import {
  buildReceipt,
  encodeTicket,
  isTicketLang,
  named,
  sendTicket,
  type ReceiptDesign,
  type TicketLang,
  type TicketOrderType,
} from '../kitchen/escpos-printer';
import { KitchenService } from '../kitchen/kitchen.service';
import {
  OrderEventType,
  OrderEventsService,
  TableLessCounts,
  changedItem,
} from '../realtime/order-events.service';
import { BookingHold, TablesService } from '../tables/tables.service';
import { LicenceService } from '../licence/licence.service';
import { BillLineDto, RequestBillDto } from './dto/request-bill.dto';
import { CreateOrderDto } from './dto/create-order.dto';
import { ChangeOrderTypeDto } from './dto/change-order-type.dto';
import { UpdateOrderDetailsDto } from './dto/update-order-details.dto';
import { MoveOrderDto } from './dto/move-order.dto';
import { AddItemDto, MAX_NOTE_LENGTH } from './dto/add-item.dto';
import { AddItemsDto } from './dto/add-items.dto';
import { UpdateItemDto } from './dto/update-item.dto';
import { RequestItemCancelDto, SettleItemCancelDto } from './dto/cancel-item.dto';
import { SetItemServedDto } from './dto/set-item-served.dto';
import { CancelOrderDto } from './dto/cancel-order.dto';
import { MoveItemsDto } from './dto/move-items.dto';
import { RejectItemsDto } from './dto/reject-items.dto';
import { DEFAULT_ORDER_PAGE_SIZE, OrderQueryDto } from './dto/order-query.dto';
import { PendingOrderQueryDto } from './dto/pending-order-query.dto';
import { PublicCreateOrderDto } from './dto/public-create-order.dto';
import { StockLedgerService } from '../stock/stock-ledger.service';
import { OrderJournalService } from '../order-journal/order-journal.service';
import { menuBaseUrl } from '../../common/utils/menu-base-url';
import { Placement, placementWhere, serviceFits, servicesLeaving } from './service-placement';
import {
  deliveryFeeFor,
  pausedUntil,
} from '../settings/branch-settings';

/// Tickets now print by themselves, which moves an order to SENT_TO_KITCHEN
/// while the guest is still at the table. Adding has to survive that, or the
/// follow-up order the auto-printer is built for could never be taken.
/// The clock as a room reads it: "19:30", in the branch's own time.
function hhmm(at: Date): string {
  return `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`;
}

/// SERVED is on the list, and has to be. A table that has had everything it
/// ordered is exactly the table that orders again: coffee after the mains,
/// another round of drinks. Leaving it off meant the guest's new dish could
/// not be accepted and a waiter could not add one either — the order had to
/// be finished and a second one opened at the same table, which is not how
/// anybody works. [syncOrderStatusFromItems] takes the order back out of
/// SERVED once there is something on it nobody has carried over yet.
const APPENDABLE_STATUSES = [
  'PENDING',
  'OPEN',
  'SENT_TO_KITCHEN',
  'COOKING',
  'READY',
  'SERVED',
];
/// An order can be split while it is in service and nobody has paid on it.
/// PENDING is left out: a guest's order nobody has accepted is not the
/// till's to cut up yet.
const SPLITTABLE_STATUSES = ['OPEN', 'SENT_TO_KITCHEN', 'COOKING', 'READY', 'SERVED'];
/// Виды заказа без стола, которые вливаются друг в друга (8 дек 2026). Заказ
/// в зале сюда не входит: его пересаживают за стол (`PATCH /orders/:id/table`).
const MERGEABLE_TYPES = ['TAKEAWAY', 'DELIVERY', 'STAFF'];
/// Курьер уже забрал еду: дописывать в эту поездку нечего — пакет уехал.
const COURIER_GONE = ['PICKED_UP', 'ON_THE_ROAD', 'DELIVERED'];
/// Items can be marked served once the order is live in service — not while
/// it's still a draft/pending, cancelled, or closed.
const SERVEABLE_STATUSES = [
  'OPEN',
  'SENT_TO_KITCHEN',
  'COOKING',
  'READY',
  'SERVED',
  'OUT_FOR_DELIVERY',
];
/// From which states the *whole order* can be handed to the guest.
///
/// Named at arm's length from SERVEABLE_STATUSES above on purpose: that one
/// is about a single line being carried to the table, this one about the
/// order being over the counter and done with. Two constants a letter apart
/// would be read as a typo by the next person, and one of them would quietly
/// get "fixed".
///
/// Deliberately not just READY. The box only reaches READY when the kitchen
/// screen says every dish is done, and a cafe that does not use the screen
/// would never get there — leaving its staff unable to record something they
/// have plainly just done. PENDING is excluded because nobody has accepted
/// the order yet, and the closed states because it is over. OUT_FOR_DELIVERY
/// is absent for the same reason a delivery is refused outright: a courier
/// hands that one over, not anybody here.
const HANDOVER_STATUSES = ['OPEN', 'SENT_TO_KITCHEN', 'COOKING', 'READY'];

/// The window when a branch row says nothing — the column's own default.
const DEFAULT_KITCHEN_CANCEL_MINUTES = 5;

const CANCELLABLE_STATUSES = [
  'PENDING',
  'OPEN',
  'SENT_TO_KITCHEN',
  'COOKING',
  'READY',
  'OUT_FOR_DELIVERY',
];

const ORDER_INCLUDE = {
  items: {
    include: {
      // The dish's picture as it was when the line was taken, not as the
      // menu has it now. A dish that has since been rephotographed — or
      // deleted — still shows the guest what they ordered.
      image: { select: { id: true, folderName: true, ext: true } },
      extras: true,
      comboSlots: {
        include: {
          options: { include: { extras: true } },
        },
      },
    },
    // Ties broken by when the line was taken, then by id: several dishes
    // sent together share a sort order, and without a tiebreak the database
    // is free to hand them back in a different order every time — which
    // reshuffles the round groups on screen between refreshes.
    orderBy: [
      { sortOrder: 'asc' as const },
      { createdAt: 'asc' as const },
      { id: 'asc' as const },
    ],
  },
  orderPromotions: true,
  // Clients list orders without the floor plan in hand — an order card that
  // shows only a number cannot say which table it belongs to. Cheaper than
  // making every client load and join the table list itself.
  serviceCharges: { orderBy: { createdAt: 'asc' } },
  table: { select: { id: true, name: true } },
} satisfies Prisma.OrderInclude;

/// An order as the list endpoint loads it.
type ListedOrder = Prisma.OrderGetPayload<{ include: typeof ORDER_INCLUDE }>;

/// Attaches the derived per-line status, whether the line is still billed,
/// and whether the order as a whole is still waiting to be taken.
///
/// All three are computed from columns the client already receives, but
/// working them out is a precedence question with a right answer — leaving it
/// to three separate apps is how they come to disagree.
function withItemStatus<
  T extends { items: OrderItemRow[]; orderStatus: OrderStatus } & CourierDueSource,
>(order: T, feeToCafe = false) {
  return {
    ...withCourierDue(order, feeToCafe),
    // An order can be OPEN and still be waiting for someone here to take it.
    // That is not a contradiction: the status says the order is live, and this
    // says nobody on this floor has accepted its lines. An order arriving over
    // sync is exactly that — on the server that took it the order is finished
    // and paid, and here not one of its dishes has been agreed to. Screens
    // showed the raw status and read "OPEN" as "dealt with".
    // A settled order is waiting for nobody. A bill that was closed, or an
    // order that came off, can still hold lines nothing ever locked — a guest
    // adding from the app onto an order that was already finished — and this
    // used to report them as an order awaiting acceptance. The till paints
    // that badge before it looks at the status, so a paid bill read "waiting
    // to be accepted" with no way to accept anything, because the accept
    // action only exists while the order is PENDING.
    awaitingAcceptance:
      order.orderStatus !== 'CLOSED' &&
      order.orderStatus !== 'CANCELLED' &&
      order.items.some(
        (item) => item.lockedAt === null && item.cancelledAt === null,
      ),
    // The image row is joined only to build the URL; the client has no use
    // for the folder and extension it was assembled from.
    items: order.items.map(({ image, ...item }) => ({
      ...item,
      status: orderItemStatus(item),
      billed: isBillable(item),
      imageUrl: imageUrl(image ?? null),
    })),
  };
}

/// withItemStatus over a list, with the branch's delivery-fee setting
/// (`branches.delivery_fee_to_cafe`) read once for the whole list — and only
/// for deliveries that carry no choice of their own.
async function withItemStatuses<
  T extends { items: OrderItemRow[]; orderStatus: OrderStatus; branchId: string } & CourierDueSource,
>(prisma: PrismaService, orders: T[]) {
  const keep = await deliveryFeeToCafeOf(
    prisma,
    orders.filter(needsBranchFeeFlag).map((o) => o.branchId),
  );
  return orders.map((o) => withItemStatus(o, keep.has(o.branchId)));
}

/// Имена тех, кто добавил подзаказ и кто закрыл заказ.
///
/// Колонки `added_by` и `closed_by` держат id сотрудника; касса показывает
/// имя. Одним запросом на весь ответ, а не на каждый заказ. У строк, взятых
/// до этих колонок, автора нет — имя null, и касса его не рисует.
async function withAuthorNames<
  T extends { closedBy: string | null; items: { addedBy: string | null }[] },
>(prisma: PrismaService, orders: T[]) {
  const ids = new Set<string>();
  for (const order of orders) {
    if (order.closedBy) ids.add(order.closedBy);
    for (const item of order.items) if (item.addedBy) ids.add(item.addedBy);
  }
  const users = ids.size
    ? await prisma.user.findMany({
        where: { id: { in: [...ids] } },
        select: { id: true, username: true, phone: true },
      })
    : [];
  const names = new Map(users.map((u) => [u.id, u.username ?? u.phone]));
  const nameOf = (id: string | null) => (id ? names.get(id) ?? null : null);
  return orders.map((order) => ({
    ...order,
    closedByName: nameOf(order.closedBy),
    items: order.items.map((item) => ({ ...item, addedByName: nameOf(item.addedBy) })),
  }));
}

/// A Json column as the receipt builder wants it.
///
/// Checked by the DTO on the way in and stored as JSON; a row from before
/// the column existed is null. Anything else is treated as nothing rather
/// than thrown over — a malformed setting should cost a branch its styling,
/// not its receipt.
const jsonMap = <T>(value: unknown): T | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as T)
    : null;

type OrderItemRow = {
  image?: { id: string; folderName: string; ext: string } | null;
  lockedAt: Date | null;
  printedAt: Date | null;
  kitchenStatus: string;
  served: boolean;
  cancelRequestedAt: Date | null;
  cancelledAt: Date | null;
  chargeGuest: boolean;
};

/// True when a P2002 came from the named unique constraint. Both order-create
/// paths treat a P2002 as "another request won the table's single active-order
/// slot"; now that a second unique index exists on (shift_id, order_number),
/// they have to tell the two apart instead of assuming.
function isUniqueViolation(err: unknown, constraint: string): boolean {
  if (!(err instanceof Prisma.PrismaClientKnownRequestError) || err.code !== 'P2002') {
    return false;
  }
  const target = err.meta?.target;
  if (typeof target === 'string') return target === constraint;
  if (Array.isArray(target)) return target.includes(constraint);
  return false;
}

/// The three names captured together at order time.
///
/// A ticket prints in its printer's language, and by then the dish may have
/// been renamed or deleted — so every language is snapshotted alongside the
/// price, not looked up again when the paper comes out.
const nameSnapshots = (source: {
  nameEn: string;
  nameRu?: string | null;
  nameTm?: string | null;
}) => ({
  nameSnapshot: source.nameEn,
  nameRuSnapshot: source.nameRu ?? null,
  nameTmSnapshot: source.nameTm ?? null,
});

/// A dish's name with the portion it was sold in, both in the language the
/// paper prints in.
const portionOn = (
  name: string,
  line: {
    variantName: string | null;
    variantNameRu: string | null;
    variantNameTm: string | null;
  },
  lang: TicketLang,
) => {
  const portion = named(
    {
      nameSnapshot: line.variantName ?? '',
      nameRuSnapshot: line.variantNameRu,
      nameTmSnapshot: line.variantNameTm,
    },
    lang,
  );
  return portion ? `${name} (${portion})` : name;
};

/// Stands in for "no order of its own" when a basket is priced before it is
/// sent. Never stored; it only has to match nothing.
const NO_ORDER = '00000000-0000-0000-0000-000000000000';

/// The part of Prisma a promotion evaluation touches, named so the same code
/// can run inside the transaction that prices an order and outside it when a
/// bill is printed.
type PromotionReader = Pick<
  Prisma.TransactionClient,
  'dishCategory' | 'comboCategory' | 'promotion' | 'orderPromotion'
>;

/// An order line as the engine needs it priced.
type BillableLine = {
  id: string;
  itemType: 'DISH' | 'COMBO';
  dishId: string | null;
  comboId: string | null;
  unitPrice: Prisma.Decimal;
  quantity: number;
};

dayjs.extend(utcPlugin);
dayjs.extend(timezonePlugin);

/// Одна строка времени в счёте. `discount` — за неё уже заплатил ушедший гость.
export interface TimeLine {
  sessionId: string;
  name: string;
  amount: Prisma.Decimal | number | string;
  discount?: boolean;
}

/// Чем кончается строка «Гость 1 рассчитался · счёт №5» — по номеру её находят.
export const guestBillTail = (orderNumber: number) => `· счёт №${publicOrderNumber(orderNumber)}`;

@Injectable()
export class OrdersService {
  private readonly logger = new Logger(OrdersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly kitchen: KitchenService,
    private readonly autoPrint: AutoPrintService,
    private readonly events: OrderEventsService,
    private readonly tables: TablesService,
    private readonly receiptLogo: ReceiptLogoService,
    private readonly stock: StockLedgerService,
    private readonly licence: LicenceService,
    private readonly journal: OrderJournalService,
  ) {}

  /// Paged, filtered and searched on the server.
  ///
  /// The admin used to pull every order for the shift and sift them in the
  /// browser; once the list is paged that stops working, because a match on
  /// page 4 is simply not in memory. So status, date range and free text all
  /// happen in SQL.
  async listOrders(ctx: RequestContext, query: OrderQueryDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? DEFAULT_ORDER_PAGE_SIZE;
    const search = query.search?.trim();

    const createdAt: Prisma.DateTimeFilter = {};
    if (query.dateFrom) createdAt.gte = new Date(query.dateFrom);
    if (query.dateTo) createdAt.lte = new Date(query.dateTo);

    // A number typed into the search box is almost always an order number, but
    // it could equally be part of a table's name ("Table 12"), so both are
    // tried rather than guessing.
    const asNumber = search && /^\d+$/.test(search) ? Number(search) : null;
    // A short number (1…100) is the public one printed on the ticket: it
    // stands for every running number that shows as it — 7, 107, 207… — and
    // the list puts the live and the newest first, which is the one the
    // guest at the counter means. A longer number is the full running one.
    const orderNumbers =
      asNumber !== null ? await this.orderNumbersFor(ctx.branchId, asNumber) : [];

    const waiterScope = await this.waiterScope(ctx);

    // Начало сегодняшнего дня по часам филиала, а не планшета: тем же
    // способом, каким его находит сводка.
    const settledFrom = query.settledToday
      ? await this.startOfBranchDay(ctx.branchId)
      : null;

    // A table joined into a banquet runs no bill of its own — asking for its
    // orders means asking for the party's.
    const tableId = query.tableId
      ? await this.seatedTableId(query.tableId)
      : undefined;

    const where: Prisma.OrderWhereInput = {
      branchId: ctx.branchId,
      ...waiterScope,
      // A named status wins: asking for both is asking two questions, and
      // the specific one is the one that was typed.
      ...(query.status
        ? { orderStatus: query.status }
        : query.live
          ? { orderStatus: { notIn: ['CLOSED', 'CANCELLED'] as const } }
          : {}),
      ...(tableId ? { tableId } : {}),
      ...(query.orderType ? { orderType: query.orderType } : {}),
      ...(Object.keys(createdAt).length > 0 ? { createdAt } : {}),
      ...(search
        ? {
            // AND-ed rather than sharing the waiter scope's OR — otherwise a
            // search would quietly widen a waiter's view to the whole branch.
            AND: [{ OR: [
              ...(orderNumbers.length > 0 ? [{ orderNumber: { in: orderNumbers } }] : []),
              { customerName: { contains: search, mode: 'insensitive' as const } },
              { customerPhone: { contains: search, mode: 'insensitive' as const } },
              { note: { contains: search, mode: 'insensitive' as const } },
              { table: { name: { contains: search, mode: 'insensitive' as const } } },
              {
                items: {
                  some: { nameSnapshot: { contains: search, mode: 'insensitive' as const } },
                },
              },
            ] }],
          }
        : {}),
    };

    // What is still running comes first, then what is finished with, each
    // newest first. A cashier is answering the room: an order from an hour
    // ago that is still open matters more than one settled a minute ago.
    //
    // Two buckets rather than one sort, because the thing being sorted on —
    // "is this order still live" — is not a column, and the list is paged:
    // sorting a page after it arrives would leave a live order stranded on
    // page three. AND-ed rather than spread over `where`, which already
    // carries an orderStatus of its own whenever one was asked for.
    const live: Prisma.OrderWhereInput = {
      AND: [where, { orderStatus: { notIn: ['CLOSED', 'CANCELLED'] as const } }],
    };
    // Рабочий список — стол, «Доставка», «С собой», «Персонал» — доделанных
    // не показывает совсем (Расул, 8 дек 2026: «кассиры ошибаются»): кассир
    // открывал закрытый счёт вместо живого. Они остаются там, где их
    // спрашивают прямо: под названным статусом («Доставлены», «Отменённые»),
    // за выбранные даты и в «Все заказы», который флага не шлёт. Форма
    // ответа прежняя — меняется только, какие строки в нём, так что старая
    // касса получает это без обновления.
    const workingList =
      query.settledToday === true && !query.status && !query.dateFrom && !query.dateTo;
    const settled: Prisma.OrderWhereInput = {
      AND: [
        where,
        { orderStatus: { in: ['CLOSED', 'CANCELLED'] as const } },
        ...(workingList ? [{ id: { in: [] as string[] } }] : []),
        // Граница, которая режет только доделанные: экран стола показывает
        // сегодняшний день, но счёт, открытый вчера и живой до сих пор,
        // остаётся на нём — за столом сидят, и закрывать его будут отсюда.
        ...(settledFrom ? [{ createdAt: { gte: settledFrom } }] : []),
      ],
    };

    const [liveTotal, settledTotal] = await Promise.all([
      this.prisma.order.count({ where: live }),
      this.prisma.order.count({ where: settled }),
    ]);
    // Сумма корзин, а не счёт по общему условию: граница по дате лежит на
    // одной из них, и общий счёт назвал бы заказы, которых в списке нет.
    const total = liveTotal + settledTotal;
    const totalPages = Math.max(1, Math.ceil(total / limit));

    // Asking past the end returns the last page rather than nothing. The list
    // refreshes itself on every realtime event, so a cashier sitting on the
    // last page can have it vanish under them when an order closes — and an
    // empty screen reads as "no orders", not "you drifted off the end".
    const safePage = Math.min(page, totalPages);
    const skip = (safePage - 1) * limit;

    const items: ListedOrder[] = [];
    if (skip < liveTotal) {
      items.push(
        ...(await this.prisma.order.findMany({
          where: live,
          include: ORDER_INCLUDE,
          orderBy: { createdAt: 'desc' },
          skip,
          take: limit,
        })),
      );
    }
    if (items.length < limit) {
      items.push(
        ...(await this.prisma.order.findMany({
          where: settled,
          include: ORDER_INCLUDE,
          orderBy: { createdAt: 'desc' },
          // Where this page lands once the live ones are behind it.
          skip: Math.max(0, skip - liveTotal),
          take: limit - items.length,
        })),
      );
    }

    return {
      items: await withAuthorNames(this.prisma, await withItemStatuses(this.prisma, items)),
      total,
      page: safePage,
      limit,
      totalPages,
    };
  }

  /// Полночь сегодняшнего дня по часам филиала.
  ///
  /// Не по часам планшета: они врут — об этом заведён отдельный разбор
  /// (`/box-clock-check`), — и кафе, где смена кончается в два ночи, живёт
  /// по своему поясу, а не по тому, что настроили на планшете.
  private async startOfBranchDay(branchId: string): Promise<Date> {
    const branch = await this.prisma.branch.findUnique({
      where: { id: branchId },
      select: { timezone: true },
    });
    return dayjs()
      .tz(branch?.timezone || 'Asia/Ashgabat')
      .startOf('day')
      .toDate();
  }

  /// Начало кассового дня: полночь плюс `day_start_minutes`, как в отчётах.
  /// В 01:00 при начале в 05:00 идёт ещё вчерашний день.
  private async startOfTradingDay(branchId: string): Promise<Date> {
    const branch = await this.prisma.branch.findUnique({
      where: { id: branchId },
      select: { timezone: true, dayStartMinutes: true },
    });
    return tradingDayStart(new Date(), branch?.timezone, branch?.dayStartMinutes);
  }

  /// A waiter sees their own section, not the whole branch: the tables they
  /// are assigned to, plus anything they opened or served themselves (a
  /// takeaway has no table to be assigned to). Empty for anyone else, who sees
  /// the branch.
  private async waiterScope(ctx: RequestContext): Promise<Prisma.OrderWhereInput> {
    if (!(await this.isWaiterRole(ctx.roleId))) return {};
    return {
      OR: [
        { table: { waiterAssignments: { some: { waiterId: ctx.userId } } } },
        { createdBy: ctx.userId },
        { servedBy: ctx.userId },
      ],
    };
  }

  /// «Мой заработок»: доля официанта от услуг на его заказах (#172).
  ///
  /// Правило одно с отчётом «Бонусы» в кабинете (сервер:
  /// bonus-report.service.ts), иначе официант и хозяин назовут разные суммы:
  /// - только закрытые счета — открытый ещё никому не заплатил;
  /// - пропорционально тому, что гость заплатил: списанное, возвращённое и
  ///   ещё не отданный долг — не заработок (PAID_PART);
  /// - заказ — того, кто его обслужил, иначе того, кто открыл. Раньше сюда
  ///   шли все столы зоны, и двое на одном столе получали за один счёт оба;
  /// - день заказа — кассовый день, когда его открыли, как в отчётах: кафе,
  ///   чей день начинается в пять утра, не обнуляет заработок в полночь.
  ///
  /// Доля берётся из снимка в строке заказа, а не из справочника: кафе,
  /// поменявшее процент сегодня, не переписывает выплаты за прошлый месяц.
  /// Время стола — тоже услуга, но доли у него нет, и сюда оно не попадает.
  ///
  /// Старая колонка tax_total складывается как есть: до переезда на услуги
  /// (1 дек 2026) процент за обслуживание целиком считался деньгами зала, и
  /// доли у него не было. В «Бонусы» кабинета эти заказы не идут.
  ///
  /// Кассир и администратор видят весь филиал. Считает сервер: история в
  /// приложении листается страницами, и сумма страницы — не сумма смены.
  async earnings(ctx: RequestContext) {
    const mine = (await this.isWaiterRole(ctx.roleId))
      ? Prisma.sql`AND ${ORDER_STAFF} = ${ctx.userId}::uuid AND COALESCE(ev.role = 'WAITER', true)`
      : Prisma.empty;
    const today = await this.startOfTradingDay(ctx.branchId);
    const rows = await this.prisma.$queryRaw<
      { today: boolean; orders: number; earned: Prisma.Decimal; turnover: Prisma.Decimal }[]
    >`
      SELECT o.created_at >= ${today} AS today,
             COUNT(*)::int AS orders,
             COALESCE(SUM(ROUND(o.tax_total * ${PAID_PART}, 2) + COALESCE(sc.share, 0)), 0) AS earned,
             COALESCE(SUM(o.total), 0) AS turnover
      FROM orders o
      ${paidJoins(ctx.branchId)}
      ${ROLE_THEN_JOIN}
      LEFT JOIN LATERAL (
        SELECT SUM(ROUND(c.total * c.staff_share_percent / 100 * ${PAID_PART}, 2)) AS share
        FROM order_service_charges c
        WHERE c.order_id = o.id AND c.direction = 'CHARGE' AND c.staff_share_percent > 0
      ) sc ON true
      WHERE o.branch_id = ${ctx.branchId}::uuid AND o.order_status = 'CLOSED' ${mine}
      GROUP BY 1`;

    const shape = (part: typeof rows) => ({
      orders: part.reduce((n, r) => n + r.orders, 0),
      serviceCharge: sumMoney(part.map((r) => r.earned)).toFixed(2),
      turnover: sumMoney(part.map((r) => r.turnover)).toFixed(2),
    });
    return { today: shape(rows.filter((r) => r.today)), allTime: shape(rows) };
  }

  async listPendingOrders(ctx: RequestContext, query: PendingOrderQueryDto = {}) {
    const where: Prisma.OrderWhereInput = {
      branchId: ctx.branchId,
      orderStatus: 'PENDING',
    };

    if (query.tableId) {
      const table = await this.prisma.diningTable.findUnique({
        where: { id: query.tableId },
        include: { hall: true },
      });
      if (!table || table.hall.branchId !== ctx.branchId) {
        httpFail(400, 'tableId does not belong to this branch');
      }

      if (await this.isWaiterRole(ctx.roleId)) {
        const assignment = await this.prisma.waiterTableAssignment.findUnique({
          where: { tableId_waiterId: { tableId: query.tableId, waiterId: ctx.userId } },
        });
        if (!assignment) {
          httpFail(403, 'You are not assigned to this table');
        }
      }

      // A table joined into a banquet keeps no orders of its own; listing by
      // it means listing the party's.
      where.tableId = table!.parentTableId ?? query.tableId;
    } else if (await this.isWaiterRole(ctx.roleId)) {
      const assignments = await this.prisma.waiterTableAssignment.findMany({
        where: { waiterId: ctx.userId },
        select: { tableId: true },
      });
      where.tableId = { in: assignments.map((a) => a.tableId) };
    }

    return this.prisma.order.findMany({
      where,
      include: ORDER_INCLUDE,
      orderBy: { createdAt: 'desc' },
    });
  }

  /// «С собой» и доставка, пробитые с планшета этого стола и ещё не
  /// закрытые. Официанту — когда стол его или ничей: так же, как он о таком
  /// заказе и слышит.
  async listFromTable(ctx: RequestContext, tableId: string) {
    const table = await this.prisma.diningTable.findUnique({
      where: { id: tableId },
      include: { hall: true },
    });
    if (!table || table.hall.branchId !== ctx.branchId) {
      httpFail(400, 'tableId does not belong to this branch');
    }
    await this.assertWaiterMayTakeFromTable(ctx, tableId);
    const rows = await this.prisma.order.findMany({
      where: {
        branchId: ctx.branchId,
        tableId: null,
        fromTableId: tableId,
        orderStatus: { notIn: ['CLOSED', 'CANCELLED'] },
      },
      include: ORDER_INCLUDE,
      orderBy: { createdAt: 'asc' },
    });
    return withAuthorNames(this.prisma, await withItemStatuses(this.prisma, rows));
  }

  /// Официант берёт заказ «со стола», если стол его — или ничей: о таком
  /// заказе тогда слышат все официанты, и принять его должен мочь любой.
  /// Стол, который продаётся часами и только часами: бильярд, приставка,
  /// караоке-комната. Еду в его счёт не пробивают — рядом стоит обычный
  /// столик, и она идёт туда, своим счётом и своим чеком (Расул, 16 дек
  /// 2026: «за время платит отдельно, за еду отдельно»).
  ///
  /// Время сюда не попадает: его счёт открывает `openTableBill`, минуя этот
  /// путь, — иначе игру нельзя было бы ни начать, ни остановить.
  private async assertTableTakesFood(tableId: string | null | undefined) {
    if (!tableId) return;
    const table = await this.prisma.diningTable.findUnique({
      where: { id: tableId },
      select: { name: true, timeOnly: true },
    });
    if (table?.timeOnly) {
      httpFail(400, `Стол «${table.name}» продаётся только временем — еда идёт на обычный стол`);
    }
  }

  private async assertWaiterMayTakeFromTable(ctx: RequestContext, tableId: string) {
    if (!(await this.isWaiterRole(ctx.roleId))) return;
    const holders = await this.prisma.waiterTableAssignment.findMany({
      where: { tableId },
      select: { waiterId: true },
    });
    if (holders.length > 0 && !holders.some((h) => h.waiterId === ctx.userId)) {
      httpFail(403, 'You are not assigned to this table');
    }
  }

  async getOrder(ctx: RequestContext, id: string) {
    return this.findOwned(id, ctx.branchId);
  }

  /// Where this table's bill actually lives: itself, or the head of the party
  /// it has been pushed into.
  private async seatedTableId(tableId: string): Promise<string> {
    const table = await this.prisma.diningTable.findUnique({
      where: { id: tableId },
      select: { parentTableId: true },
    });
    return table?.parentTableId ?? tableId;
  }

  /// The table's single active order (PENDING/OPEN/in-service), or null — so
  /// the waiter can open a table and see its live order, whatever its status.
  async getActiveForTable(ctx: RequestContext, tableId: string) {
    if (!tableId) httpFail(400, 'tableId is required');
    const table = await this.prisma.diningTable.findUnique({
      where: { id: tableId },
      include: { hall: true },
    });
    if (!table || table.hall.branchId !== ctx.branchId) {
      httpFail(400, 'tableId does not belong to this branch');
    }
    // Asking about a table joined into a banquet answers with the banquet's
    // order — that is the bill the people sitting there are running.
    return this.findActiveOrderForTable(table!.parentTableId ?? table!.id);
  }

  async createOrder(ctx: RequestContext, dto: CreateOrderDto) {
    const shift = await this.prisma.shift.findFirst({
      where: { branchId: ctx.branchId, status: 'OPEN' },
    });
    if (!shift) {
      httpFail(400, 'No open shift — open a shift before creating orders');
    }

    if (dto.orderType === 'DELIVERY' && !dto.deliveryAddress?.trim()) {
      httpFail(400, 'deliveryAddress is required for a DELIVERY order');
    }

    // What the branch charges for delivery. The channel switches and the
    // pause are deliberately not read here: on the server they guard the
    // *guest* ordering path, and this is the till. A cashier taking a
    // delivery by phone is not stopped because the website is not selling
    // delivery today — and `delivery_enabled` is false by default, so
    // reading it here would have refused every delivery order ever placed.
    const { deliveryFee: branchDeliveryFee } =
      await this.prisma.branch.findUniqueOrThrow({
        where: { id: ctx.branchId },
        select: { deliveryFee: true },
      });
    // Что кассир сказал про эту поездку, если сказал. Ноль — тоже ответ
    // («везу бесплатно»), поэтому проверяем наличие поля, а не истинность.
    const manualDeliveryFee = dto.deliveryFee != null ? money(dto.deliveryFee) : null;
    // Район службы: цена — её тариф, а не филиала и не кассира.
    const region =
      dto.orderType === 'DELIVERY' && dto.deliveryRegionId != null
        ? await regionOnOrder(this.prisma, ctx.branchId, dto.deliveryRegionId, dto.customerPhone)
        : null;

    let hold: BookingHold | null = null;
    let besideOrderId: string | null = null;
    if (dto.orderType === 'DINE_IN') {
      if (!dto.tableId) {
        httpFail(400, 'tableId is required for a DINE_IN order');
      }
      const table = await this.prisma.diningTable.findUnique({
        where: { id: dto.tableId },
        include: { hall: true },
      });
      if (!table || table.hall.branchId !== ctx.branchId) {
        httpFail(400, 'tableId does not belong to this branch');
      }

      // A table joined into a banquet has no bill of its own: the party is
      // one party, so the order opens at the head table whichever of them
      // was tapped.
      dto = { ...dto, tableId: table!.parentTableId ?? table!.id };
      // Проверяем головной стол, а не тот, на который нажали: счёт откроется
      // у него, и именно его правило решает, можно ли сюда еду.
      await this.assertTableTakesFood(dto.tableId);

      // A waiter serves their own section. The same rule already guarded
      // accepting and editing an order; opening one was the way around it.
      // Only applied to DINE_IN — a takeaway order has no table to be
      // assigned to, and cashiers/admins are not waiters so this is a no-op
      // for them.
      await this.assertWaiterAssignedToOrderTable(ctx, dto.tableId!);

      // One active order per table: a table with a live order
      // (PENDING/OPEN/…, i.e. not closed or cancelled) does not open a
      // second one — the basket goes onto the one that is already there, as
      // its own round.
      //
      // It used to say "reuse it" and then return that order without the
      // items. The caller got a 201 and an order back, so nothing looked
      // wrong, and the dishes that had just been sent were dropped on the
      // floor. The only way to find out was that they never came.
      //
      // A second trip to a table is the ordinary case, not an error: the
      // console has no "add to this order" button, so a cashier picks the
      // table, fills the basket and sends it exactly as they did the first
      // time.
      const active = await this.findActiveOrderForTable(dto.tableId!);
      if (active && dto.newBill === true) {
        // Второй счёт того же стола: стоит рядом с основным, как отделённый
        // (split_from_order_id), — правило «один основной счёт на стол» цело.
        besideOrderId = active.splitFromOrderId ?? active.id;
      } else if (active) {
        await this.tables.markOccupied(dto.tableId);
        // Order-level words — the note, the customer's name — are not
        // carried over. The order already has its own, and replacing the
        // first trip's note with the second's would lose a line just as
        // quietly as dropping the dishes did.
        return this.addItems(ctx, active.id, { items: dto.items });
      }

      // A table with a booking close enough stops taking anyone else — unless
      // the waiter says to seat them anyway, in which case the till and the
      // manager hear about it.
      hold = await this.assertBookable(
        ctx,
        dto.tableId!,
        dto.overrideBookingHold === true,
      );
    }

    const booking =
      dto.orderType === 'DINE_IN'
        ? await this.bookingCharge(ctx.branchId, dto.tableId)
        : null;

    // Каждая строка проверяется до того, как заказ появится.
    //
    // Заказ вставлялся первым, а строки добавлялись циклом ниже. Любая
    // проверка, упавшая на второй строке, оставляла за собой половину
    // заказа: кассе уходил 400, а заказ уже жил — занимал стол, числился
    // открытым и уезжал на кухню. Так на коробке завелись #45, где из двух
    // блюд записалось одно, и #46 вовсе без блюд — ровно то, от чего
    // предостерегает комментарий в CreateOrderDto.
    //
    // Проверка читает тот же справочник теми же резолверами, что и запись,
    // поэтому отказ случается здесь, до первой записи.
    await this.assertItemsOrderable(ctx.branchId, dto.items);

    // Заказ, который не успел собраться, отменяется в catch — поэтому он
    // нужен снаружи try.
    let created: Awaited<ReturnType<OrdersService['insertNewOrder']>> | null = null;
    try {
      created = await this.insertNewOrder(shift!, {
        tenantId: ctx.tenantId,
        branchId: ctx.branchId,
        tableId: dto.orderType === 'DINE_IN' ? dto.tableId : undefined,
        splitFromOrderId: besideOrderId,
        orderType: dto.orderType,
        guestsCount: dto.guestsCount,
        customerName: dto.customerName,
        customerPhone: dto.customerPhone,
        // Only carried on a delivery; a dine-in order with an address
        // would just be confusing on the ticket.
        deliveryAddress: dto.orderType === 'DELIVERY' ? dto.deliveryAddress!.trim() : null,
        // Цена филиала — пока кассир не сказал другого. Своей цифры у
        // запроса когда-то не отнимали, и одна и та же поездка стоила
        // столько, сколько вспомнил принявший звонок; теперь поставленная
        // руками цена видна как таковая и живёт в своей колонке. Пересчёт
        // ниже доводит дело до конца: он читает ту же пару и решает порог
        // бесплатной доставки, когда цену никто не ставил.
        deliveryFee:
          dto.orderType === 'DELIVERY' ? (manualDeliveryFee ?? branchDeliveryFee) : 0,
        deliveryFeeOverride: dto.orderType === 'DELIVERY' ? manualDeliveryFee : null,
        // Кому идёт доставка: что выбрал кассир, иначе снимок настройки
        // филиала (insertNewOrder). Не доставка — NULL.
        deliveryFeeToCafe: dto.orderType === 'DELIVERY' ? (dto.deliveryFeeToCafe ?? null) : null,
        ...region,
        // Ко времени: кухня получит заказ за полчаса до него (AutoPrintService).
        scheduledFor: dto.scheduledFor ? new Date(dto.scheduledFor) : null,
        // What the table cost, if it was held for this guest. Snapshotted
        // here and not read from the branch again: the price can change
        // tomorrow and this bill must not change with it.
        bookingFee: booking?.bookingFee ?? 0,
        reservationId: booking?.reservationId ?? null,
        note: dto.note,
        createdBy: ctx.userId,
        servedBy: ctx.userId,
      });
      // An order staff opened is theirs already — it lands OPEN, not PENDING.
      const acceptedAt = this.staffAcceptanceStamp(created);
      for (const [index, item] of dto.items.entries()) {
        const quantity = item.quantity ?? 1;
        if (item.itemType === 'DISH') {
          await this.addDishItem(ctx.branchId, created.id, item, quantity, acceptedAt, 1, index, ctx.userId);
        } else {
          await this.addComboItem(ctx.branchId, created.id, item, quantity, acceptedAt, 1, index, ctx.userId);
        }
      }
      // До пересчёта: автоуслуги — часть суммы, а не приписка к ней.
      await this.attachAutoServices({
        id: created.id,
        branchId: ctx.branchId,
        orderType: dto.orderType,
        tableId: dto.orderType === 'DINE_IN' ? (dto.tableId ?? null) : null,
      });
      // Стол держали — за это берут отдельно, один раз на бронь. Там, где
      // плата осталась в колонке заказа, список пуст.
      if (booking?.services.length) {
        await this.attachBookingServices(created.id, booking.services);
      }
      await this.recomputeTotals(created.id);

      const withItems = await this.findOwned(created.id, ctx.branchId);
      this.autoPrint.schedule(created.id);
      await this.tables.markOccupied(withItems.tableId);
      await this.journal.recordAfter(ctx, {
        action: 'order.created',
        order: { id: withItems.id, orderNumber: withItems.orderNumber },
        amount: withItems.total,
        details: {
          type: withItems.orderType,
          table: withItems.tableId,
          items: briefItems(withItems.items),
        },
      });
      await this.notifyOrderChanged(withItems, 'ORDER_UPDATED', withItems);
      if (hold) await this.announceOverride(ctx, hold, withItems.orderNumber);
      return withItems;
    } catch (err) {
      // Проверка выше ловит всё, что можно предвидеть, но не обрыв посреди
      // записи — упавшую базу, блюдо, снятое между проверкой и вставкой.
      // Если заказ уже появился, а строки нет, он отменяется здесь: заказ,
      // о котором кассе сказали «не создан», не должен занимать стол и
      // уезжать на кухню.
      if (created) await this.abandonHalfMadeOrder(created.id, ctx.userId);

      // A duplicate order number should be unreachable now that numbers come
      // from the shift counter — surface it rather than mistaking it for the
      // table race below and handing back somebody else's order.
      if (isUniqueViolation(err, 'orders_shift_order_number')) throw err;

      // The table already has an order open (orders_one_active_per_table).
      //
      // Two different things arrive here. One is a race — two tills creating
      // at the same instant. The other, and by far the commoner, is a second
      // trip to the same table: the console has no "add to this order"
      // button, so a cashier fills the basket and sends it exactly as they
      // did the first time.
      //
      // This used to return the order that already existed and stop. Both
      // callers got a 201 and an order back, so nothing looked wrong — and
      // the basket that had just been sent was dropped on the floor. The
      // dishes were never ordered, and the only way to find out was that
      // they never came.
      //
      // So the items go onto the order that won, as their own round, which
      // is what a second trip to a table is. A genuine race lands the same
      // way and loses nothing either.
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002' &&
        dto.orderType === 'DINE_IN' &&
        dto.tableId
      ) {
        const active = await this.findActiveOrderForTable(dto.tableId);
        if (active) {
          await this.tables.markOccupied(dto.tableId);
          // Order-level words — the note, the customer's name — are not
          // carried over. The order already has its own, and replacing the
          // first trip's note with the second's would lose a line just as
          // quietly as dropping the dishes did.
          return this.addItems(ctx, active.id, { items: dto.items });
        }
      }
      throw err;
    }
  }

  /// Прогнать строки заказа через те же резолверы, что и запись, ничего не
  /// записывая.
  ///
  /// Нужно ровно для одного: чтобы отказ — «блюдо продаётся порциями»,
  /// снятое блюдо, блюдо чужого филиала, несобранное комбо — случился до
  /// того, как появится заказ. Резолверы только читают справочник, так что
  /// второй проход по ним ничего не стоит, кроме пары запросов.
  private async assertItemsOrderable(branchId: string, items: AddItemDto[]) {
    for (const item of items) {
      if (item.itemType === 'DISH') {
        await this.priceDishLine(branchId, item);
      } else {
        if (!item.comboId) httpFail(400, 'comboId is required for a COMBO item');
        await this.buildComboSlots(branchId, item.comboId!, item.comboSlotSelections ?? []);
      }
    }
  }

  /// Убрать заказ, который не успел собраться.
  ///
  /// Отмена, а не удаление: строка заказа уже записана, её захватили
  /// триггеры синка, и удалять её здесь значило бы расходиться с сервером
  /// (R8 контракта синка). Отменённый заказ не виден ни на кухне, ни на
  /// плане зала и не мешает завести на столе новый.
  ///
  /// Своя ошибка гасится: наверх должна уйти та, из-за которой заказ не
  /// собрался, а не та, что случилась при уборке.
  private async abandonHalfMadeOrder(orderId: string, userId?: string | null) {
    try {
      const order = await this.prisma.order.update({
        where: { id: orderId },
        data: {
          orderStatus: 'CANCELLED',
          cancelledReason: 'Заказ не собрался: строку не приняли',
          cancelledBy: userId ?? null,
          cancelledAt: new Date(),
        },
        select: { tableId: true },
      });
      await this.kitchen.stopItemsForCancelledOrder(orderId);
      await this.tables.releaseIfNoActiveOrders(order.tableId);
    } catch (e) {
      this.logger.error(`не удалось отменить недособранный заказ ${orderId}: ${e}`);
    }
  }

  async addItem(ctx: RequestContext, orderId: string, dto: AddItemDto) {
    const order = await this.findOwned(orderId, ctx.branchId);
    this.requireStatus(order, APPENDABLE_STATUSES, 'Order is closed for new items');
    await this.assertCanEditOrder(ctx, order);
    // Счёт игры открыт на бильярдном столе — дописать в него еду нельзя.
    await this.assertTableTakesFood(order.tableId);

    // Staff put it on the ticket themselves, so there is nobody left to
    // confirm it — unless the order has not been accepted at all yet, in
    // which case acceptOrder stamps the whole thing at once.
    const acceptedAt = this.staffAcceptanceStamp(order);
    const round = await this.nextRound(order.id);
    const sort = await this.nextSort(order.id);
    const quantity = dto.quantity ?? 1;
    if (dto.itemType === 'DISH') {
      await this.addDishItem(
        ctx.branchId,
        order.id,
        dto,
        quantity,
        acceptedAt,
        round,
        sort,
        ctx.userId,
      );
    } else {
      await this.addComboItem(
        ctx.branchId,
        order.id,
        dto,
        quantity,
        acceptedAt,
        round,
        sort,
        ctx.userId,
      );
    }

    await this.recomputeTotals(order.id);
    const updated = await this.findOwned(order.id, ctx.branchId);
    this.autoPrint.schedule(order.id);
    // A dish added to an order the kitchen had already finished takes it
    // out of READY — the floor was being told the food was up while a new
    // dish sat unmade.
    await this.kitchen.syncOrderStatusFromItems(order.id);
    // A dish added to an order that had been handed over means it has
    // not been handed over any more — even before anyone accepts it.
    await this.syncServedFromItems(order.id);
    await this.journal.recordAfter(ctx, {
      action: 'order.items_added',
      order: { id: updated.id, orderNumber: updated.orderNumber },
      details: { round, items: briefItems(updated.items.filter((i) => i.roundNumber === round)) },
    });
    await this.notifyOrderChanged(updated, 'ORDER_UPDATED', updated);
    return updated;
  }

  /// Adds several items in one go. Same rules as [addItem], applied once for
  /// the batch so a tray of dishes costs one status check, one totals
  /// recalculation and one kitchen ticket.
  /// Предзаказ к брони, набранный на кассе (Расул, 10 Dec 2026).
  ///
  /// Тот же вид, что у предзаказа гостя с сайта: заказ «в зал» без стола,
  /// строки не приняты (lockedAt пусто), поэтому кухня о них не слышит, пока
  /// гостей не посадят — тогда PreordersService отдаёт стол и отправляет
  /// строки на кухню. `add` дописывает блюда, `remove` снимает строки по id;
  /// предзаказ без строк отменяется. Возвращает id заказа или null.
  async changeBookingPreorder(
    ctx: RequestContext,
    booking: { status: string; orderId: string | null; customerName: string | null; customerPhone: string | null; guestsCount: number | null },
    add: AddItemDto[],
    remove: string[],
  ): Promise<string | null> {
    const existing = booking.orderId
      ? await this.prisma.order.findUnique({ where: { id: booking.orderId } })
      : null;
    const live =
      existing && existing.branchId === ctx.branchId && ['PENDING', 'OPEN'].includes(existing.orderStatus)
        ? existing
        : null;
    if (live?.sentAt) {
      httpFail(400, 'The preorder is already in the kitchen — add dishes to the table order');
    }
    if (add.length > 0) await this.assertItemsOrderable(ctx.branchId, add);

    let orderId = live?.id ?? null;
    if (orderId && remove.length > 0) {
      await this.prisma.orderItem.deleteMany({ where: { orderId, id: { in: remove }, lockedAt: null } });
    }
    if (!orderId && add.length > 0) {
      const shift = await this.prisma.shift.findFirst({
        where: { branchId: ctx.branchId, status: 'OPEN' },
      });
      if (!shift) httpFail(400, 'No open shift — open a shift before creating orders');
      const created = await this.insertNewOrder(shift!, {
        tenantId: ctx.tenantId,
        branchId: ctx.branchId,
        orderType: 'DINE_IN',
        // Не принятая бронь — ждущий заказ, как у предзаказа с сайта.
        orderStatus: booking.status === 'PENDING' ? 'PENDING' : 'OPEN',
        guestsCount: booking.guestsCount ?? undefined,
        customerName: booking.customerName,
        customerPhone: booking.customerPhone,
        note: 'Preorder for a reservation',
        createdBy: ctx.userId,
        servedBy: ctx.userId,
      });
      orderId = created.id;
    }
    if (!orderId) return null;

    const sort = await this.nextSort(orderId);
    for (const [index, item] of add.entries()) {
      const quantity = item.quantity ?? 1;
      // acceptedAt null: строка ждёт посадки гостей, кухня её не видит.
      if (item.itemType === 'DISH') {
        await this.addDishItem(ctx.branchId, orderId, item, quantity, null, 1, sort + index, ctx.userId);
      } else {
        await this.addComboItem(ctx.branchId, orderId, item, quantity, null, 1, sort + index, ctx.userId);
      }
    }

    const left = await this.prisma.orderItem.count({ where: { orderId, cancelledAt: null } });
    if (left === 0) {
      await this.prisma.order.update({
        where: { id: orderId },
        data: { orderStatus: 'CANCELLED', cancelledAt: new Date(), cancelledReason: 'Предзаказ снят' },
      });
      const gone = await this.findOwned(orderId, ctx.branchId);
      await this.notifyOrderChanged(gone, 'ORDER_UPDATED', gone);
      return null;
    }
    await this.recomputeTotals(orderId);
    const updated = await this.findOwned(orderId, ctx.branchId);
    if (add.length > 0) {
      await this.journal.recordAfter(ctx, {
        action: 'order.items_added',
        order: { id: updated.id, orderNumber: updated.orderNumber },
        details: { preorder: true, items: briefItems(updated.items) },
      });
    }
    await this.notifyOrderChanged(updated, 'ORDER_UPDATED', updated);
    return orderId;
  }

  async addItems(ctx: RequestContext, orderId: string, dto: AddItemsDto) {
    const order = await this.findOwned(orderId, ctx.branchId);
    this.requireStatus(order, APPENDABLE_STATUSES, 'Order is closed for new items');
    await this.assertCanEditOrder(ctx, order);
    // Счёт игры открыт на бильярдном столе — дописать в него еду нельзя.
    await this.assertTableTakesFood(order.tableId);

    const acceptedAt = this.staffAcceptanceStamp(order);
    // One number for the whole submission: a waiter adding three dishes at
    // once made one trip to the table, not three.
    const round = await this.nextRound(order.id);
    const sort = await this.nextSort(order.id);
    for (const [index, item] of dto.items.entries()) {
      const quantity = item.quantity ?? 1;
      if (item.itemType === 'DISH') {
        await this.addDishItem(
          ctx.branchId,
          order.id,
          item,
          quantity,
          acceptedAt,
          round,
          sort + index,
          ctx.userId,
        );
      } else {
        await this.addComboItem(
          ctx.branchId,
          order.id,
          item,
          quantity,
          acceptedAt,
          round,
          sort + index,
          ctx.userId,
        );
      }
    }

    await this.recomputeTotals(order.id);
    const updated = await this.findOwned(order.id, ctx.branchId);
    this.autoPrint.schedule(order.id);
    // A dish added to an order the kitchen had already finished takes it
    // out of READY — the floor was being told the food was up while a new
    // dish sat unmade.
    await this.kitchen.syncOrderStatusFromItems(order.id);
    // A dish added to an order that had been handed over means it has
    // not been handed over any more — even before anyone accepts it.
    await this.syncServedFromItems(order.id);
    await this.journal.recordAfter(ctx, {
      action: 'order.items_added',
      order: { id: updated.id, orderNumber: updated.orderNumber },
      details: { round, items: briefItems(updated.items.filter((i) => i.roundNumber === round)) },
    });
    await this.notifyOrderChanged(updated, 'ORDER_UPDATED', updated);
    return updated;
  }

  async updateItem(ctx: RequestContext, orderId: string, itemId: string, dto: UpdateItemDto) {
    const order = await this.findOwned(orderId, ctx.branchId);
    // A guest changes their mind after the ticket has printed more often than
    // before it. assertMayEditItems below still keeps a waiter out once the
    // order is accepted — past that point a change goes through a cashier.
    this.requireStatus(order, APPENDABLE_STATUSES, 'Order is closed for changes');
    await this.assertCanEditOrder(ctx, order);

    const item = order.items.find((i) => i.id === itemId);
    if (!item) throw new NotFoundException('Order item not found');
    await this.assertMayEditItems(ctx, order);
    if (item.cancelledAt) httpFail(400, 'This line was cancelled — it cannot be changed');
    // Once it is on the table there is nothing left to change about it. The
    // guest can still refuse it, which is a different thing and goes through
    // the cancellation flow.
    if (item.served) {
      httpFail(400, 'This line was already served — it can only be refused');
    }

    // Once the kitchen has the line, the only quantity change that makes
    // sense is downwards. Asking for more is a new ticket, not a rewritten
    // one: a cook holding paper for two and handed paper for three has no way
    // to know one is already made.
    if (item.printedAt && dto.quantity !== undefined && dto.quantity > item.quantity) {
      httpFail(
        400,
        'The kitchen already has this line — add a separate line for the extra portions',
      );
    }

    if (dto.extraIds !== undefined && item.itemType !== 'DISH') {
      httpFail(400, 'extraIds can only be set on DISH items');
    }
    if (dto.variantId !== undefined && item.itemType !== 'DISH') {
      httpFail(400, 'variantId can only be set on DISH items');
    }
    if (dto.comboSlotSelections !== undefined && item.itemType !== 'COMBO') {
      httpFail(400, 'comboSlotSelections can only be set on COMBO items');
    }

    const quantity = dto.quantity ?? item.quantity;
    let unitPrice = money(item.unitPrice);

    if (
      item.itemType === 'DISH' &&
      (dto.extraIds !== undefined || dto.variantId !== undefined)
    ) {
      if (!item.dishId) httpFail(400, 'DISH item is missing dishId');

      // Порция меняется на той же строке, а не удалением и добавлением
      // заново: блюдо то же самое, круг тот же, и кухне уходит поправка к
      // её бумаге, а не новый тикет.
      // Ровно то, что возвращает resolveDishVariant: id, названия и надбавка.
      // Не полный DishVariant — на строке заказа больше ничего и не нужно.
      let variant:
        | {
            id: string;
            nameEn: string;
            nameRu: string | null;
            nameTm: string | null;
            priceDelta: Prisma.Decimal;
          }
        | null
        | undefined;
      if (dto.variantId !== undefined) {
        const dish = await this.prisma.dish.findUnique({
          where: { id: item.dishId },
          include: { variants: { orderBy: { sortOrder: 'asc' } } },
        });
        if (!dish || dish.branchId !== ctx.branchId || dish.deletedAt) {
          httpFail(400, 'This dish no longer belongs to the branch');
        }
        variant = this.resolveDishVariant(dish!, dto.variantId);
      }

      // Дополнения переписываются целиком только когда их прислали; иначе
      // на строке остаются прежние, и цену надо складывать из них.
      const extras =
        dto.extraIds !== undefined
          ? await this.resolveDishExtras(item.dishId, dto.extraIds)
          : item.extras.map((e) => ({ id: e.extraId ?? '', priceDelta: e.priceDelta }));
      const extrasTotal = sumMoney(extras.map((e) => money(e.priceDelta)));
      const variantDelta =
        variant === undefined ? money(item.variantPriceDelta ?? 0) : money(variant?.priceDelta ?? 0);
      unitPrice = round2(money(item.priceSnapshot).add(extrasTotal).add(variantDelta));

      await this.prisma.$transaction(async (tx) => {
        if (dto.extraIds !== undefined) {
          await tx.orderItemExtra.deleteMany({ where: { orderItemId: itemId } });
          const fresh = await this.resolveDishExtras(item.dishId!, dto.extraIds!);
          if (fresh.length) {
            await tx.orderItemExtra.createMany({
              data: fresh.map((e) => ({
                orderItemId: itemId,
                extraId: e.id,
                ...nameSnapshots(e),
                priceDelta: e.priceDelta,
              })),
            });
          }
        }
        await tx.orderItem.update({
          where: { id: itemId },
          data: {
            quantity,
            note: dto.note ?? item.note,
            unitPrice,
            totalPrice: round2(unitPrice.mul(quantity)),
            // Снимок порции переписывается весь сразу, как при добавлении:
            // id — чтобы техкарта нашлась, названия — чтобы чек и тикет
            // печатались на своём языке.
            ...(variant === undefined
              ? {}
              : {
                  variantId: variant?.id ?? null,
                  variantName: variant?.nameEn ?? null,
                  variantNameRu: variant?.nameRu ?? null,
                  variantNameTm: variant?.nameTm ?? null,
                  variantPriceDelta: variant ? money(variant.priceDelta) : null,
                }),
          },
        });
      });
    } else if (item.itemType === 'COMBO' && dto.comboSlotSelections !== undefined) {
      if (!item.comboId) httpFail(400, 'COMBO item is missing comboId');
      const { slotBuilds, unitPrice: comboUnitPrice, basePrice } = await this.buildComboSlots(
        ctx.branchId,
        item.comboId,
        dto.comboSlotSelections,
      );
      unitPrice = comboUnitPrice;

      await this.prisma.$transaction(async (tx) => {
        await tx.orderItemComboSlot.deleteMany({ where: { orderItemId: itemId } });
        await tx.orderItem.update({
          where: { id: itemId },
          data: {
            quantity,
            note: dto.note ?? item.note,
            priceSnapshot: basePrice,
            unitPrice,
            totalPrice: round2(unitPrice.mul(quantity)),
            comboSlots: {
              create: slotBuilds.map((s) => ({
                comboSlotId: s.comboSlotId,
                nameSnapshot: s.nameSnapshot,
                nameRuSnapshot: s.nameRuSnapshot,
                nameTmSnapshot: s.nameTmSnapshot,
                options: {
                  create: s.options.map((o) => ({
                    dishId: o.dishId,
                    nameSnapshot: o.nameSnapshot,
                    nameRuSnapshot: o.nameRuSnapshot,
                    nameTmSnapshot: o.nameTmSnapshot,
                    priceDelta: o.priceDelta,
                    pick: o.pick,
                    extras: { create: o.extras },
                  })),
                },
              })),
            },
          },
        });
      });
    } else {
      await this.prisma.orderItem.update({
        where: { id: itemId },
        data: {
          quantity,
          note: dto.note ?? item.note,
          totalPrice: round2(unitPrice.mul(quantity)),
        },
      });
    }

    await this.recomputeTotals(order.id);
    const updated = await this.findOwned(order.id, ctx.branchId);

    // The kitchen is holding paper that no longer matches. Send an amendment
    // rather than clearing printedAt — that would make the auto-printer treat
    // the line as brand new and print the whole thing again.
    if (item.printedAt) {
      const after = updated.items.find((i) => i.id === itemId);
      if (after) {
        await this.kitchen.printAmendTicket(order, item, {
          quantity: after.quantity,
          nameSnapshot: after.nameSnapshot,
          nameRuSnapshot: after.nameRuSnapshot,
          nameTmSnapshot: after.nameTmSnapshot,
          // Порцию тоже: её можно поменять на той же строке, а у повара на
          // руках бумага со старой.
          variantName: after.variantName,
          variantNameRu: after.variantNameRu,
          variantNameTm: after.variantNameTm,
          note: after.note,
          extras: after.extras,
          comboSlots: after.comboSlots,
        });
      }
    }

    await this.journal.recordAfter(ctx, {
      action: 'order.item_changed',
      order: { id: updated.id, orderNumber: updated.orderNumber },
      details: { item: briefItems([item])[0], quantity },
    });
    await this.notifyOrderChanged(updated, 'ORDER_ITEM_CHANGED', {
      ...updated,
      ...changedItem(item),
    });
    return updated;
  }

  /// Снять со счёта строку, которой кухня ещё не видела.
  ///
  /// Пока это было «только пока заказ открыт», снять лишнее нельзя было ровно
  /// тогда, когда это нужно: заказ ушёл на кухню, гость дозаказал ещё одно
  /// блюдо и передумал — а строка, которую никто не готовит, держалась в
  /// счёте до самой оплаты. Теперь живой заказ не мешает: смотрят на строку,
  /// а не на заказ.
  ///
  /// Напечатанную строку этот путь не трогает: её готовят, о снятии кухне
  /// надо сказать бумагой, и кто за неё платит, решает кассир. Это отмена —
  /// `POST :id/items/:itemId/cancel`.
  async removeItem(ctx: RequestContext, orderId: string, itemId: string) {
    const order = await this.findOwned(orderId, ctx.branchId);
    this.requireStatus(order, APPENDABLE_STATUSES, 'Order is closed for changes');
    await this.assertCanEditOrder(ctx, order);

    const item = order.items.find((i) => i.id === itemId);
    if (!item) throw new NotFoundException('Order item not found');
    await this.assertMayEditItems(ctx, order);
    if (item.cancelledAt) httpFail(400, 'This line is already cancelled');
    if (item.printedAt || item.served) {
      httpFail(
        400,
        'The kitchen already has this line — take it off with ' +
          'POST /orders/:id/items/:itemId/cancel, which tells them and decides who pays',
      );
    }

    await this.prisma.orderItem.delete({ where: { id: itemId } });
    await this.recomputeTotals(order.id);
    const updated = await this.findOwned(order.id, ctx.branchId);
    await this.journal.recordAfter(ctx, {
      action: 'order.item_removed',
      order: { id: updated.id, orderNumber: updated.orderNumber },
      amount: item.totalPrice,
      details: { item: briefItems([item])[0] },
    });
    await this.notifyOrderChanged(updated, 'ORDER_UPDATED', updated);
    return updated;
  }

  /// Поставить на заказ услугу из справочника филиала.
  ///
  /// Название и цена снимаются копией: справочник живёт своей жизнью, а чек
  /// должен остаться таким, каким его выдали. Деньги считает [recomputeTotals]
  /// — здесь ставится только сама строка.
  ///
  /// Одну и ту же услугу можно поставить дважды: два часа VIP-комнаты это две
  /// строки, и запрещать второе нажатие значит решать за зал.
  /// Поставить на заказ услуги, которые встают сами.
  ///
  /// Так процент за обслуживание переехал в справочник услуг. Он и был
  /// услугой — «за то, что вас обслужили», — просто заведённой мимо
  /// справочника: число на филиале, своя колонка в заказе, свой расчёт
  /// рядом с расчётом услуг и своя строка в чеке. Теперь это обычная
  /// услуга с флагом, и кафе заводит её себе само, как VIP-комнату.
  ///
  /// За столом — услуги столов: ничейная на все, с залом — на заказы этого
  /// зала, со столом — на него. Без стола — только услуги, заведённые ровно
  /// для этого вида заказа («С собой», «Доставка», «Персонал», 8 дек 2026):
  /// пятнадцать процентов «за обслуживание» навынос брать не за что, а вот
  /// упаковку — есть за что.
  ///
  /// [unlessFits] — место, где заказ стоял до пересадки: услуги, которые
  /// подходили и ему, уже стояли (или кассир их снял), и второй раз их не
  /// ставим.
  ///
  /// Снимок берётся тот же, что у услуги, поставленной руками: подорожавшая
  /// завтра услуга не должна переписать сегодняшний счёт.
  private async attachAutoServices(
    order: {
      id: string;
      branchId: string;
      orderType: string;
      tableId: string | null;
    },
    db: Prisma.TransactionClient | PrismaService = this.prisma,
    unlessFits?: Placement,
  ): Promise<void> {
    const place = await this.placementOf(order, db);

    let services = await db.serviceCharge.findMany({
      where: {
        branchId: order.branchId,
        isAuto: true,
        isActive: true,
        deletedAt: null,
        // «По закупочной» сама не встаёт никогда: её ставит админ руками.
        atCost: false,
        // Плата за бронь — тоже автоуслуга, но встаёт она не за то, что гость
        // сел за стол, а за то, что стол держали. Её ставит bookingServices,
        // один раз на бронь; попади она сюда, кафе брало бы за бронь с
        // каждого заказа за столом (17 дек 2026).
        onBooking: false,
        ...placementWhere(place),
      },
      orderBy: { sortOrder: 'asc' },
    });
    if (unlessFits) services = services.filter((s) => !serviceFits(s, unlessFits));
    if (services.length === 0) return;

    // Повторно не ставим: заказ за столом дозаказывают, и второй заход не
    // должен приносить вторые пятнадцать процентов.
    const already = new Set(
      (
        await db.orderServiceCharge.findMany({
          where: { orderId: order.id },
          select: { serviceChargeId: true },
        })
      ).map((r) => r.serviceChargeId),
    );

    for (const service of services) {
      if (already.has(service.id)) continue;
      await db.orderServiceCharge.create({
        data: {
          orderId: order.id,
          serviceChargeId: service.id,
          nameSnapshot: service.name,
          nameRuSnapshot: service.nameRu,
          nameTmSnapshot: service.nameTm,
          nameTrSnapshot: service.nameTr,
          direction: service.direction,
          chargeType: service.chargeType,
          amount: service.amount,
          atCost: false,
          // Снимок доли персонала: поменяв её завтра, кафе не перепишет
          // вчерашние выплаты официантам (17 дек 2026).
          staffSharePercent: service.staffSharePercent,
        },
      });
    }
  }

  /// Те же автоуслуги, но для корзины, которую ещё не отправили.
  ///
  /// Касса спрашивает цену до создания заказа, и на кнопке должна стоять та
  /// сумма, которую гость заплатит. Раньше это обеспечивал процент филиала,
  /// который считался отдельно и там, и тут; теперь обе стороны читают один
  /// справочник.
  private async autoServicesFor(
    branchId: string,
    orderType: string,
    tableId: string | null | undefined,
  ): Promise<AppliedService[]> {
    const place = await this.placementOf({ orderType, tableId: tableId ?? null });
    const services = await this.prisma.serviceCharge.findMany({
      where: {
        branchId,
        isAuto: true,
        isActive: true,
        deletedAt: null,
        // «По закупочной» сама не встаёт никогда: её ставит админ руками.
        atCost: false,
        // Плата за бронь берётся за придержанный стол, а не за сам заказ:
        // в корзине гостя, который ничего не бронировал, ей делать нечего.
        onBooking: false,
        ...placementWhere(place),
      },
      orderBy: { sortOrder: 'asc' },
    });
    return services.map((s) => ({
      direction: s.direction,
      chargeType: s.chargeType,
      amount: s.amount,
      // Имена нужны не расчёту, а корзине: гость должен видеть, за что с
      // него берут, а не «плюс 6.75» без объяснения.
      name: s.name,
      nameRu: s.nameRu,
      nameTm: s.nameTm,
      nameTr: s.nameTr,
    }));
  }

  /// Где стоит заказ: вид, стол и зал этого стола. Стол — только у заказа в
  /// зале: у остальных он не читается.
  private async placementOf(
    order: { orderType: string; tableId: string | null },
    db: Prisma.TransactionClient | PrismaService = this.prisma,
  ): Promise<Placement> {
    const tableId = order.orderType === 'DINE_IN' ? order.tableId : null;
    const hallId = tableId
      ? (
          await db.diningTable.findUnique({
            where: { id: tableId },
            select: { hallId: true },
          })
        )?.hallId ?? null
      : null;
    return { orderType: order.orderType, tableId, hallId };
  }

  /// Заказ переехал — стол на стол, со стола в «С собой», из «Доставки» за
  /// стол: автоуслуги старого места, которые новому не подходят, уходят, а
  /// услуги нового места встают (см. [servicesLeaving]). Поставленное
  /// кассиром руками остаётся.
  private async reseatAutoServices(
    tx: Prisma.TransactionClient,
    order: { id: string; branchId: string },
    from: Placement,
    to: Placement,
  ): Promise<void> {
    const rows = await tx.orderServiceCharge.findMany({
      where: { orderId: order.id },
      select: {
        id: true,
        createdBy: true,
        serviceCharge: {
          select: { isAuto: true, hallId: true, tableId: true, orderType: true },
        },
      },
    });
    const leaving = servicesLeaving(rows, from, to);
    if (leaving.length > 0) {
      await tx.orderServiceCharge.deleteMany({ where: { id: { in: leaving.map((r) => r.id) } } });
    }
    await this.attachAutoServices(
      { id: order.id, branchId: order.branchId, orderType: to.orderType, tableId: to.tableId },
      tx,
      from,
    );
  }

  /// Снять автоуслугу может не всякий.
  ///
  /// Услугу, которую кассир поставил руками, он руками и снимает. А та, что
  /// встаёт сама, — это цена заведения: пятнадцать процентов за
  /// обслуживание отменяет тот, кому это позволено, иначе они перестают
  /// быть обязательными.
  private async assertMayWaive(ctx: RequestContext, serviceChargeId: string | null) {
    if (!serviceChargeId) return;
    const service = await this.prisma.serviceCharge.findUnique({
      where: { id: serviceChargeId },
      select: { isAuto: true, name: true, nameRu: true },
    });
    if (!service?.isAuto) return;
    // Тем же вопросом, что и охранник маршрутов: сначала личное
    // разрешение, потом роль. Иначе право, выданное одному кассиру в
    // «Сотрудниках», здесь бы не сработало — а выдают его именно так.
    if (!(await hasPermission(this.prisma, ctx, 'orders.waive_service'))) {
      // С именем услуги: кассир снимает птички с нескольких сразу, и
      // «эту услугу» не говорит ему, какую птичку вернуть на место.
      const name = service.nameRu?.trim() || service.name;
      httpFail(403, `«${name}» снимает только тот, кому позволено`);
    }
  }

  /// «По закупочной» ставит и снимает только тот, у кого orders.cost_price —
  /// по умолчанию владелец и админ филиала, не кассир.
  private async assertMayCostPrice(ctx: RequestContext) {
    if (!(await hasPermission(this.prisma, ctx, 'orders.cost_price'))) {
      httpFail(403, '«По закупочной» ставит и снимает только администратор');
    }
  }

  /// Во что заказ обошёлся кафе — для кассы, которая ставит «По закупочной»:
  /// сумма по техкартам и строки, у которых себестоимости нет.
  async orderCost(ctx: RequestContext, orderId: string) {
    const order = await this.findOwned(orderId, ctx.branchId);
    const { cost, unpriced } = await this.stock.orderCost(this.prisma, order.id);
    return { cost: cost.toFixed(2), unpriced };
  }

  /// Счёт стола под время: бильярд открывает счёт до первой еды.
  ///
  /// Обычный заказ без блюд создать нельзя и не нужно — CreateOrderDto
  /// требует хотя бы одну строку, и это правило держит коробку от заказов
  /// «ни о чём». Бильярд же начинается с пустого счёта: гость садится
  /// играть, время идёт, а еду он может не взять вовсе. Поэтому отдельная
  /// дверь, а не ослабленная проверка в общей.
  ///
  /// Счёт уже открыт — возвращаем его: время ложится на тот же счёт, что и
  /// еда, и стол держит его до оплаты.
  ///
  /// `separate` — новая компания, а прошлый счёт стола ещё не закрыт: счёт
  /// встаёт рядом, как второй счёт стола в createOrder.
  async openTableBill(ctx: RequestContext, tableId: string, separate = false) {
    const shift = await this.prisma.shift.findFirst({
      where: { branchId: ctx.branchId, status: 'OPEN' },
    });
    if (!shift) httpFail(400, 'No open shift — open a shift before starting a table');

    const table = await this.prisma.diningTable.findUnique({
      where: { id: tableId },
      include: { hall: true },
    });
    if (!table || table.hall.branchId !== ctx.branchId) {
      httpFail(400, 'tableId does not belong to this branch');
    }
    // Стол, объединённый в банкет, своего счёта не имеет: счёт у головного.
    const head = table!.parentTableId ?? table!.id;

    const active = await this.activeOrderRowForTable(head);
    if (active && !separate) {
      await this.tables.markOccupied(head);
      return { id: active.id, orderNumber: active.orderNumber, tableId: head, opened: false };
    }

    const created = await this.insertNewOrder(shift!, {
      tenantId: ctx.tenantId,
      branchId: ctx.branchId,
      tableId: head,
      splitFromOrderId: active ? (active.splitFromOrderId ?? active.id) : null,
      orderType: 'DINE_IN',
      createdBy: ctx.userId,
      servedBy: ctx.userId,
    });
    await this.tables.markOccupied(head);
    // Автоуслуги места — как у любого заказа за столом. Без этого счёт,
    // открытый временем, навсегда остался бы без процента за обслуживание:
    // услуги встают при создании заказа, а дописывание блюд их не трогает.
    // На счёте с одним временем процент посчитается в ноль — его база это
    // еда после акций (order-pricing.ts) — и оживёт с первой едой.
    await this.attachAutoServices({
      id: created.id,
      branchId: ctx.branchId,
      orderType: 'DINE_IN',
      tableId: head,
    });
    await this.recomputeTotals(created.id);
    const opened = await this.findOwned(created.id, ctx.branchId);
    await this.journal.recordAfter(ctx, {
      action: 'order.created',
      order: { id: opened.id, orderNumber: opened.orderNumber },
      amount: opened.total,
      details: { type: opened.orderType, table: opened.tableId, items: 'время стола' },
    });
    await this.notifyOrderChanged(opened, 'ORDER_UPDATED', opened);
    return { id: opened.id, orderNumber: opened.orderNumber, tableId: head, opened: true };
  }

  /// Строки счёта за время стола: игра целиком или по игрокам, и «минус» за
  /// каждого, кто уже рассчитался отдельным счётом.
  ///
  /// Фиксированные суммы, посчитанные сеансом, с названиями, которые гость
  /// читает. Процент за обслуживание на них не встаёт — он считается от еды
  /// после акций (order-pricing.ts).
  ///
  /// Строки этой игры (`sessionIds` — вся цепочка переносов) переписываются,
  /// а не добавляются: поправленное время меняет счёт, а не удваивает его.
  async putTimeLines(
    ctx: RequestContext,
    orderId: string,
    sessionIds: string[],
    lines: TimeLine[],
  ) {
    const order = await this.findOwned(orderId, ctx.branchId);
    this.requireStatus(order, APPENDABLE_STATUSES, 'Order is closed for new items');

    await this.prisma.$transaction(async (tx) => {
      await tx.orderServiceCharge.deleteMany({
        where: { orderId: order.id, tableSessionId: { in: sessionIds } },
      });
      for (const line of lines) await this.writeTimeLine(tx, ctx, order.id, line);
      await this.recomputeTotalsIn(tx, order.id);
    });

    const updated = await this.findOwned(order.id, ctx.branchId);
    for (const line of lines) {
      await this.journal.recordAfter(ctx, {
        action: 'order.service_added',
        order: { id: updated.id, orderNumber: updated.orderNumber },
        amount: money(line.amount),
        details: { name: line.name },
      });
    }
    await this.notifyOrderChanged(updated, 'ORDER_UPDATED', updated);
    return updated;
  }

  private async writeTimeLine(
    tx: Prisma.TransactionClient,
    ctx: RequestContext,
    orderId: string,
    line: TimeLine,
  ) {
    const name = line.name.slice(0, 120);
    await tx.orderServiceCharge.create({
      data: {
        orderId,
        serviceChargeId: null,
        tableSessionId: line.sessionId,
        nameSnapshot: name,
        nameRuSnapshot: name,
        direction: line.discount ? 'DISCOUNT' : 'CHARGE',
        chargeType: 'FIXED',
        amount: money(line.amount),
        atCost: false,
        createdBy: ctx.userId ?? null,
      },
    });
  }

  /// Пока игра идёт, её времени в счёте нет: закрыть такой счёт — значит
  /// подарить время (15 дек 2026 — так оно и терялось, если за еду платили
  /// посреди игры).
  async assertNoRunningGame(orderId: string): Promise<void> {
    const game = await this.prisma.tableSession.findFirst({
      where: { orderId, status: { not: 'CLOSED' } },
      select: { tableId: true },
    });
    if (!game) return;
    const table = await this.prisma.diningTable.findUnique({
      where: { id: game.tableId },
      select: { name: true },
    });
    httpFail(
      409,
      `Стол «${table?.name ?? '—'}» ещё играет — остановите игру или рассчитайте уходящего гостя отдельно`,
    );
  }

  /// Счёт ушедшего гостя отменили, а игра уже посчитана: его доля
  /// возвращается в главный счёт, иначе её не заплатит никто. Пока игра идёт,
  /// возвращать нечего — на стопе отменённый счёт просто не вычтется.
  private async returnGuestShare(
    ctx: RequestContext,
    order: { id: string; orderNumber: number; serviceCharges: { tableSessionId: string | null }[] },
  ) {
    const sessionIds = order.serviceCharges
      .map((c) => c.tableSessionId)
      .filter((id): id is string => !!id);
    if (!sessionIds.length) return;
    const minus = await this.prisma.orderServiceCharge.findMany({
      where: {
        tableSessionId: { in: sessionIds },
        direction: 'DISCOUNT',
        nameSnapshot: { endsWith: guestBillTail(order.orderNumber) },
        order: { orderStatus: { notIn: ['CLOSED', 'CANCELLED'] } },
      },
      select: { id: true, orderId: true },
    });
    for (const line of minus) {
      await this.prisma.$transaction(async (tx) => {
        await tx.orderServiceCharge.delete({ where: { id: line.id } });
        await this.recomputeTotalsIn(tx, line.orderId);
      });
      const main = await this.findOwned(line.orderId, ctx.branchId);
      await this.notifyOrderChanged(main, 'ORDER_UPDATED', main);
    }
  }

  /// Все гости рассчитались — главный счёт закрывается сам.
  ///
  /// Когда время стола делят на всех, в главном счёте остаётся ноль: оплату
  /// на ноль не принять, списывать нечего, и счёт висел открытым — стол занят,
  /// смену не закрыть («Алтын Бильярд», заказы №23 и №38, 21 дек 2026).
  ///
  /// `anyOrderId` — счёт гостя, который только что закрыли, или сам главный.
  /// Закрываем, лишь когда платить и ждать больше нечего: игра остановлена,
  /// итог ноль, живых блюд нет, и каждый гостевой счёт закрыт. Пока хоть один
  /// открыт, его могут отменить, и доля вернётся сюда (returnGuestShare).
  ///
  /// Звать после транзакции, закрывшей гостя: из двух оплат разом вторая
  /// увидит обе.
  async closeIfGuestsSettled(ctx: RequestContext, anyOrderId: string): Promise<void> {
    const games = await this.prisma.tableSession.findMany({
      where: {
        branchId: ctx.branchId,
        OR: [
          { orderId: anyOrderId },
          {
            id: {
              in: (
                await this.prisma.orderServiceCharge.findMany({
                  where: { orderId: anyOrderId, tableSessionId: { not: null } },
                  select: { tableSessionId: true },
                })
              ).map((c) => c.tableSessionId!),
            },
          },
        ],
      },
      select: { orderId: true },
    });
    const mainIds = [...new Set(games.map((g) => g.orderId).filter((id): id is string => !!id))];
    for (const id of mainIds) await this.closeSettledMain(ctx, id);
  }

  private async closeSettledMain(ctx: RequestContext, orderId: string): Promise<void> {
    const minus = await this.prisma.orderServiceCharge.findMany({
      where: { orderId, direction: 'DISCOUNT', tableSessionId: { not: null } },
      select: { tableSessionId: true },
    });
    if (minus.length === 0) return;
    const guestStillOwes = await this.prisma.order.count({
      where: {
        id: { not: orderId },
        orderStatus: { notIn: ['CLOSED', 'CANCELLED'] },
        serviceCharges: {
          some: {
            direction: 'CHARGE',
            tableSessionId: { in: minus.map((c) => c.tableSessionId!) },
          },
        },
      },
    });
    if (guestStillOwes > 0) return;
    if (await this.prisma.tableSession.count({ where: { orderId, status: { not: 'CLOSED' } } })) {
      return;
    }

    const closed = await this.prisma.$transaction(async (tx) => {
      // Условие в самом UPDATE: блюдо, дописанное в эту секунду, или кассир,
      // закрывший счёт руками, выигрывают.
      const { count } = await tx.order.updateMany({
        where: {
          id: orderId,
          branchId: ctx.branchId,
          orderType: 'DINE_IN',
          orderStatus: { notIn: ['PENDING', 'CLOSED', 'CANCELLED'] },
          total: 0,
          amountPaid: 0,
          items: { none: { cancelledAt: null } },
        },
        data: { orderStatus: 'CLOSED', closedAt: new Date(), closedBy: ctx.userId },
      });
      if (count === 0) return false;
      const order = await tx.order.findUniqueOrThrow({
        where: { id: orderId },
        select: { id: true, orderNumber: true, total: true },
      });
      await this.journal.record(tx, ctx, {
        action: 'order.closed',
        order: { id: order.id, orderNumber: order.orderNumber },
        amount: order.total,
        details: { by: 'guests_settled' },
      });
      return true;
    });
    if (!closed) return;
    const updated = await this.findOwned(orderId, ctx.branchId);
    await this.tables.releaseIfNoActiveOrders(updated.tableId);
    await this.notifyOrderChanged(updated, 'ORDER_UPDATED', updated);
  }

  async addServiceCharge(ctx: RequestContext, orderId: string, serviceChargeId: string) {
    const order = await this.findOwned(orderId, ctx.branchId);
    // Тот же набор статусов, что и у дописывания блюд, а не узкий
    // PENDING/OPEN: услугу ставят на живой заказ, в том числе когда кухня
    // уже готовит. VIP-комнату занимают не до того, как сделан заказ.
    this.requireStatus(order, APPENDABLE_STATUSES, 'Order is closed for new items');
    await this.assertCanEditOrder(ctx, order);

    const service = await this.prisma.serviceCharge.findFirst({
      where: {
        id: serviceChargeId,
        branchId: ctx.branchId,
        deletedAt: null,
        isActive: true,
      },
    });
    if (!service) throw new NotFoundException('Service charge not found');
    if (service.atCost) await this.assertMayCostPrice(ctx);

    await this.prisma.orderServiceCharge.create({
      data: {
        orderId: order.id,
        serviceChargeId: service.id,
        nameSnapshot: service.name,
        nameRuSnapshot: service.nameRu,
        nameTmSnapshot: service.nameTm,
        nameTrSnapshot: service.nameTr,
        // Строка «По закупочной» всегда снимает деньги, как её ни завели.
        direction: service.atCost ? 'DISCOUNT' : service.direction,
        staffSharePercent: service.staffSharePercent,
        chargeType: service.chargeType,
        amount: service.amount,
        atCost: service.atCost,
        createdBy: ctx.userId ?? null,
      },
    });

    await this.recomputeTotals(order.id);
    const updated = await this.findOwned(order.id, ctx.branchId);
    await this.journal.recordAfter(ctx, {
      action: 'order.service_added',
      order: { id: updated.id, orderNumber: updated.orderNumber },
      details: { name: service.nameRu ?? service.name },
    });
    await this.notifyOrderChanged(updated, 'ORDER_UPDATED', updated);
    return updated;
  }

  /// Весь набор услуг заказа разом: что осталось отмеченным — то и стоит.
  ///
  /// Кассир больше не добавляет услуги по одной и не снимает их по одной.
  /// Он открывает список, видит птички на тех, что уже на заказе, и
  /// переставляет их: поставил — услуга встала, снял — ушла. Это и есть
  /// одна операция, а не набор отдельных, и делать её надо целиком, иначе
  /// между двумя запросами заказ побывал бы в состоянии, которого кассир не
  /// выбирал.
  ///
  /// [note] — почему сняли. Снятая автоуслуга это решение, за которым стоит
  /// причина; строки снятых услуг удаляются, а причина остаётся на заказе.
  async setServiceCharges(
    ctx: RequestContext,
    orderId: string,
    dto: SetServiceChargesDto,
  ) {
    const order = await this.findOwned(orderId, ctx.branchId);
    this.requireStatus(order, APPENDABLE_STATUSES, 'Order is closed for new items');
    await this.assertCanEditOrder(ctx, order);

    const wanted = new Set<string>(dto.serviceChargeIds ?? []);
    const current = await this.prisma.orderServiceCharge.findMany({
      where: { orderId: order.id },
    });

    // Снимают только то, что было. Право спрашивается до единой записи:
    // половина переставленных птичек хуже, чем ни одной.
    for (const row of current) {
      if (row.serviceChargeId && !wanted.has(row.serviceChargeId)) {
        await this.assertMayWaive(ctx, row.serviceChargeId);
      }
      if (row.atCost && (!row.serviceChargeId || !wanted.has(row.serviceChargeId))) {
        await this.assertMayCostPrice(ctx);
      }
    }

    const services = await this.prisma.serviceCharge.findMany({
      where: {
        id: { in: [...wanted] },
        branchId: ctx.branchId,
        deletedAt: null,
        isActive: true,
      },
    });
    if (services.length !== wanted.size) {
      throw new NotFoundException('Service charge not found');
    }
    const alreadyOn = new Set(current.map((r) => r.serviceChargeId));
    if (services.some((sv) => sv.atCost && !alreadyOn.has(sv.id))) {
      await this.assertMayCostPrice(ctx);
    }

    const have = new Map(
      current.filter((r) => r.serviceChargeId).map((r) => [r.serviceChargeId!, r]),
    );

    await this.prisma.$transaction(async (tx) => {
      // Уже стоящие не трогаем: у них свой снимок цены, и переписать его
      // сегодняшним значило бы задним числом изменить вчерашний счёт.
      // Строку за время стола этот переключатель не снимает: её посчитал
      // сеанс, и снять её можно только закрыв или поправив сеанс. Иначе
      // «сбросить услуги» стирало бы полтора часа бильярда — у неё нет
      // service_charge_id, и она попадала бы в первое же условие.
      const gone = current.filter(
        (r) => !r.tableSessionId && (!r.serviceChargeId || !wanted.has(r.serviceChargeId)),
      );
      if (gone.length > 0) {
        await tx.orderServiceCharge.deleteMany({
          where: { id: { in: gone.map((r) => r.id) } },
        });
      }
      for (const service of services) {
        if (have.has(service.id)) continue;
        await tx.orderServiceCharge.create({
          data: {
            orderId: order.id,
            serviceChargeId: service.id,
            nameSnapshot: service.name,
            nameRuSnapshot: service.nameRu,
            nameTmSnapshot: service.nameTm,
            nameTrSnapshot: service.nameTr,
            // Строка «По закупочной» всегда снимает деньги, как её ни завели.
            direction: service.atCost ? 'DISCOUNT' : service.direction,
            staffSharePercent: service.staffSharePercent,
            chargeType: service.chargeType,
            amount: service.amount,
            atCost: service.atCost,
            createdBy: ctx.userId ?? null,
          },
        });
      }
      const note = dto.note?.trim();
      await this.journal.record(tx, ctx, {
        action: 'order.services_set',
        order: { id: order.id, orderNumber: order.orderNumber },
        // Что сняли — для «На проверке»: снятая услуга видна админу.
        details: {
          serviceChargeIds: [...wanted],
          ...(gone.length > 0
            ? {
                removed: gone.map((r) => ({
                  name: r.nameRuSnapshot ?? r.nameSnapshot,
                  direction: r.direction,
                  total: Number(r.total),
                })),
              }
            : {}),
        },
      });
      await tx.order.update({
        where: { id: order.id },
        data: { serviceNote: note ? note.slice(0, 400) : null },
      });
    });

    await this.recomputeTotals(order.id);
    const updated = await this.findOwned(order.id, ctx.branchId);
    await this.notifyOrderChanged(updated, 'ORDER_UPDATED', updated);
    return updated;
  }

  /// Снять услугу с заказа. Удаление настоящее, а не мягкое: услуга, которую
  /// поставили по ошибке, не должна остаться следом в чеке.
  async removeServiceCharge(ctx: RequestContext, orderId: string, rowId: string) {
    const order = await this.findOwned(orderId, ctx.branchId);
    this.requireStatus(order, APPENDABLE_STATUSES, 'Order is closed for new items');
    await this.assertCanEditOrder(ctx, order);

    const row = await this.prisma.orderServiceCharge.findFirst({
      where: { id: rowId, orderId: order.id },
      select: { id: true, serviceChargeId: true, total: true, nameSnapshot: true, nameRuSnapshot: true, atCost: true, direction: true },
    });
    if (!row) throw new NotFoundException('Service charge not on this order');
    await this.assertMayWaive(ctx, row.serviceChargeId);
    if (row.atCost) await this.assertMayCostPrice(ctx);

    await this.prisma.orderServiceCharge.delete({ where: { id: row.id } });
    await this.recomputeTotals(order.id);
    const updated = await this.findOwned(order.id, ctx.branchId);
    await this.journal.recordAfter(ctx, {
      action: 'order.service_removed',
      order: { id: updated.id, orderNumber: updated.orderNumber },
      amount: row.total,
      details: { name: row.nameRuSnapshot ?? row.nameSnapshot, direction: row.direction },
    });
    await this.notifyOrderChanged(updated, 'ORDER_UPDATED', updated);
    return updated;
  }

  /// A waiter asks for a line to come off, because the guest refused it.
  ///
  /// The kitchen is told straight away — stopping a cook is an operations
  /// question — but the money does not move until a cashier settles it in
  /// [settleItemCancel]. Until then the line is still on the bill.
  /// The guests have moved to another table.
  ///
  /// Everything about the order stays as it is — its number, its lines, what
  /// the kitchen is already making — because nothing about it has changed
  /// except where it is sitting. Only the table moves, which is also why this
  /// is not "close one order and open another": that would lose the round the
  /// Whether this table can take a party right now, and the booking it is
  /// holding if not.
  ///
  /// Refuses by default: a table two hours from its booking belongs to the
  /// guests who booked it. `override` is the waiter saying they have looked at
  /// the room and these guests will be gone in time — allowed, and reported.
  private async assertBookable(
    ctx: RequestContext,
    tableId: string,
    override: boolean,
  ): Promise<BookingHold | null> {
    const hold = await this.tables.bookingHold(tableId);
    if (!hold) return null;
    if (!override) {
      // Structured, not just prose: the waiter's phone writes its own sentence
      // in its own language, and needs the hour and the name to do it. The
      // message stays for anything reading the API by hand.
      throw new HttpException(
        {
          statusCode: 409,
          error: 'TABLE_HELD_FOR_BOOKING',
          message: `"${hold.tableName}" is held for ${hold.customerName} at ${hhmm(hold.reservedFor)}`,
          hold: {
            reservationId: hold.id,
            tableName: hold.tableName,
            customerName: hold.customerName,
            reservedFor: hold.reservedFor.toISOString(),
          },
        },
        409,
      );
    }
    return hold;
  }

  /// Tell the till and the manager that a held table was taken anyway.
  private async announceOverride(
    ctx: RequestContext,
    hold: BookingHold,
    orderNumber: number | null,
  ): Promise<void> {
    const who = ctx.userId
      ? await this.prisma.user.findUnique({
          where: { id: ctx.userId },
          select: { username: true },
        })
      : null;
    await this.events.bookingHoldOverridden(ctx.branchId, {
      tableName: hold.tableName,
      customerName: hold.customerName,
      reservedFor: hold.reservedFor,
      orderNumber,
      by: who?.username ?? null,
    });
  }

  /// kitchen is halfway through and give the guests a second bill.
  ///
  /// 8 дек 2026: и заказ без стола — «С собой», «Доставка», «Персонал» —
  /// садится за стол этим же путём (становится заказом в зале), а занятый
  /// стол больше не отказ: переехавший заказ встаёт рядом с его счётом
  /// отделённым (`split_from_order_id`), как при делении. Автоуслуги — нового
  /// места (см. [reseatAutoServices]).
  ///
  /// [joining]: the move is part of pushing tables together (Rasul, 11 Dec
  /// 2026 — «объединение столов если даже стол занят или забронирован»). The
  /// person joining the tables decided where the party sits, so neither the
  /// waiter's section nor a booking hold on the head stops it.
  async moveToTable(
    ctx: RequestContext,
    orderId: string,
    dto: MoveOrderDto,
    opts: { joining?: boolean } = {},
  ) {
    const order = await this.findOwned(orderId, ctx.branchId);
    this.requireStatus(order, APPENDABLE_STATUSES, 'Order is closed');
    const fromTable = order.orderType === 'DINE_IN' && !!order.tableId;
    // A waiter may move their own tables' guests; where those guests end up
    // may well be another waiter's section, which is what actually happens
    // when a party moves. An order with no table is the cashier's to seat.
    if (!opts.joining) {
      await this.assertWaiterAssignedToOrderTable(ctx, fromTable ? order.tableId : null);
    }

    if (!fromTable) {
      // Заказ без стола садится за стол: доставка уходит из счёта, услуги
      // меняются. Деньги, уже взятые против старой суммы, — сперва вернуть.
      if (money(order.amountPaid).gt(0)) {
        httpFail(
          400,
          'This order has been paid for — give the money back first; the total is about to change',
        );
      }
      await this.assertNoCourierRun(order);
    }

    const target = await this.prisma.diningTable.findUnique({
      where: { id: dto.tableId },
      include: { hall: true },
    });
    if (!target || target.hall.branchId !== ctx.branchId) {
      httpFail(400, 'tableId does not belong to this branch');
    }
    if (fromTable && target!.id === order.tableId) {
      httpFail(400, 'The order is already at that table');
    }
    // Moving onto a table that has been pushed into a banquet would put this
    // bill in the middle of somebody else's party. Move to the head of it, or
    // to a table of its own.
    if (target!.parentTableId) {
      httpFail(400, 'That table is joined to another one');
    }
    // За столом уже есть счёт — переехавший встаёт рядом отделённым: правило
    // «один открытый заказ на стол» касается только основных, и дозаказы
    // официанта и планшета по-прежнему идут в тот, что там был.
    const main = await this.prisma.order.findFirst({
      where: {
        tableId: target!.id,
        id: { not: order.id },
        splitFromOrderId: null,
        orderStatus: { notIn: ['CLOSED', 'CANCELLED'] },
      },
      orderBy: { createdAt: 'asc' },
      select: { id: true, orderNumber: true },
    });
    // Бронь держит свободный стол. За занятым гости уже сидят, и второй счёт
    // к ним ничего у брони не отнимает.
    const hold = main
      ? null
      : await this.assertBookable(
          ctx,
          target!.id,
          dto.overrideBookingHold === true || opts.joining === true,
        );

    const fromName = fromTable
      ? (
          await this.prisma.diningTable.findUniqueOrThrow({
            where: { id: order.tableId! },
            select: { name: true },
          })
        ).name
      : null;
    const from = await this.placementOf(order);
    const to: Placement = { orderType: 'DINE_IN', tableId: target!.id, hallId: target!.hallId };

    await this.prisma.$transaction(async (tx) => {
      // За свободным столом отделённый счёт становится основным: туда теперь
      // и дописывают.
      await tx.order.update({
        where: { id: order.id },
        data: {
          orderType: 'DINE_IN',
          tableId: target!.id,
          splitFromOrderId: main?.id ?? null,
        },
      });
      await this.reseatAutoServices(tx, order, from, to);
    });
    // Доставка уходит из счёта, услуги нового места встают, напечатанный
    // счёт гасится, если сумма поехала.
    await this.recomputeTotals(order.id);

    // Paper cannot be recalled: the ticket on the rail names the table the
    // guests just left, so the stations still working on this order are told
    // where the food goes now.
    const stationIds = this.stationsCooking(order);
    if (stationIds.length > 0) {
      await this.kitchen.printMoveNotice(
        order,
        stationIds,
        fromName ?? { orderType: order.orderType as TicketOrderType },
        target!.name,
      );
    }

    await this.tables.markOccupied(target!.id);
    if (fromTable) await this.tables.releaseIfNoActiveOrders(order.tableId!);

    const moved = await this.findOwned(order.id, ctx.branchId);
    await this.journal.recordAfter(ctx, {
      action: 'order.moved',
      order: { id: moved.id, orderNumber: moved.orderNumber },
      details: {
        from: fromName ?? order.orderType,
        to: target!.name,
        ...(main ? { besideOrder: main.orderNumber } : {}),
      },
    });
    await this.notifyOrderChanged(moved, 'ORDER_UPDATED', moved);
    if (hold) await this.announceOverride(ctx, hold, moved.orderNumber);
    return moved;
  }

  /**
   * Влить заказ без стола в другой открытый заказ того же вида (8 дек 2026).
   *
   * Расул: «перенести заказ с собой в другой заказ с собой, и доставка тоже
   * так же». Один гость позвонил дважды, или двое из одного офиса заказали
   * порознь, и везти надо одним пакетом. Раньше кассиру оставалось отменить
   * один заказ и набрать его заново поверх другого — с новым тикетом кухне.
   *
   * Что переезжает в целевой заказ:
   * - все строки, целиком, со своими кухонными отметками — кухне ничего не
   *   печатается заново, только записка «перенесён» тем станциям, у которых
   *   строки уже на бумаге; круги встают после кругов целевого;
   * - услуги и скидки-услуги, кроме тех, что у целевого уже есть с той же
   *   услугой филиала (процентная и так считается со всей еды, а
   *   фиксированная берётся с заказа один раз);
   * - имя и телефон гостя, если у целевого их нет; заметка дописывается.
   *
   * Что остаётся у целевого: номер, адрес, курьер и цена доставки (своя,
   * поставленная руками, или филиала — по новой сумме, с тем же порогом
   * бесплатной доставки). Доставка не удваивается: она считается одна, с
   * целевого.
   *
   * Исходный заказ отменяется пустым — сумма 0, причина «Объединён с №…» —
   * чтобы номер, история и журнал остались, а в отчётах не появились чужие
   * деньги. Деньги на нём — отказ: сперва вернуть (как при пересадке заказа
   * без стола за стол). Курьер, уже взявший исходный, — тоже отказ; на
   * целевой, пока курьер его не забрал, — можно.
   *
   * Всё — одна транзакция: строки, услуги, пересчёт целевого и отмена
   * исходного.
   */
  async mergeInto(ctx: RequestContext, orderId: string, dto: MergeOrderDto) {
    if (dto.targetOrderId === orderId) {
      httpFail(400, 'An order cannot be merged into itself');
    }
    const source = await this.findOwned(orderId, ctx.branchId);
    const target = await this.findOwned(dto.targetOrderId, ctx.branchId);
    this.requireStatus(source, SPLITTABLE_STATUSES, 'Only a live order can be merged');
    this.requireStatus(
      target,
      SPLITTABLE_STATUSES,
      'The order to merge into is closed, cancelled or not accepted yet',
    );
    if (!MERGEABLE_TYPES.includes(source.orderType)) {
      httpFail(
        400,
        'Only takeaway, delivery and staff orders are merged — a table order moves to a table',
      );
    }
    if (source.orderType !== target.orderType) {
      httpFail(400, 'Both orders must be of the same kind');
    }
    // Заказ без стола — кассира, не официанта: тот же отказ, что у пересадки.
    await this.assertWaiterAssignedToOrderTable(ctx, null);
    if (money(source.amountPaid).gt(0)) {
      httpFail(
        400,
        'This order has been paid for — give the money back first, then merge it',
      );
    }
    await this.assertNoCourierRun(source);
    if (target.orderType === 'DELIVERY') {
      const run = await this.prisma.delivery.findUnique({ where: { orderId: target.id } });
      if (run && COURIER_GONE.includes(run.status)) {
        httpFail(400, 'The courier has already taken the order to merge into');
      }
      // Деньги на доставке — это курьер заплатил на выдаче, то есть пакет уже
      // у него.
      if (money(target.amountPaid).gt(0)) {
        httpFail(400, 'The courier has already paid for the order to merge into');
      }
    }

    const intoLabel = `№${publicOrderNumber(target.orderNumber)}`;
    const fromLabel = `№${publicOrderNumber(source.orderNumber)}`;

    await this.prisma.$transaction(
      async (tx) => {
        // Состояние читается заново в транзакции: между проверкой и записью
        // кассир на другом планшете мог закрыть или оплатить любой из двух.
        const [src, dst] = await Promise.all([
          tx.order.findUniqueOrThrow({ where: { id: source.id } }),
          tx.order.findUniqueOrThrow({ where: { id: target.id } }),
        ]);
        if (
          !SPLITTABLE_STATUSES.includes(src.orderStatus) ||
          !SPLITTABLE_STATUSES.includes(dst.orderStatus) ||
          money(src.amountPaid).gt(0)
        ) {
          httpFail(409, 'One of the two orders changed meanwhile — look again and retry');
        }

        // Строки — после строк целевого, круги — после его кругов.
        const [sortBase, roundAgg] = await Promise.all([
          tx.orderItem.count({ where: { orderId: target.id } }),
          tx.orderItem.aggregate({
            where: { orderId: target.id },
            _max: { roundNumber: true },
          }),
        ]);
        const roundBase = roundAgg._max.roundNumber ?? 0;
        for (const item of source.items) {
          await tx.orderItem.update({
            where: { id: item.id },
            data: {
              orderId: target.id,
              sortOrder: sortBase + item.sortOrder,
              roundNumber: roundBase + item.roundNumber,
            },
          });
        }

        // Услуги: та же услуга филиала на целевом уже есть — вторая не нужна.
        const targetServices = new Set(
          (
            await tx.orderServiceCharge.findMany({
              where: { orderId: target.id },
              select: { serviceChargeId: true },
            })
          )
            .map((s) => s.serviceChargeId)
            .filter((id): id is string => id !== null),
        );
        const sourceServices = await tx.orderServiceCharge.findMany({
          where: { orderId: source.id },
        });
        for (const s of sourceServices) {
          if (s.serviceChargeId && targetServices.has(s.serviceChargeId)) {
            await tx.orderServiceCharge.delete({ where: { id: s.id } });
          } else {
            await tx.orderServiceCharge.update({
              where: { id: s.id },
              data: { orderId: target.id },
            });
          }
        }
        // Акции считаются заново на целевом; исходный их больше не держит.
        await tx.orderPromotion.deleteMany({ where: { orderId: source.id } });

        const note = [dst.note, src.note ? `${fromLabel}: ${src.note}` : null]
          .filter((n): n is string => !!n && n.trim().length > 0)
          .join('\n');
        await tx.order.update({
          where: { id: target.id },
          data: {
            customerName: dst.customerName ?? src.customerName,
            customerPhone: dst.customerPhone ?? src.customerPhone,
            note: note.length > 0 ? note : null,
            sentAt: dst.sentAt ?? src.sentAt,
          },
        });
        await this.recomputeTotalsIn(tx, target.id);

        await tx.order.update({
          where: { id: source.id },
          data: {
            orderStatus: 'CANCELLED',
            cancelledReason: `Объединён с ${intoLabel}`,
            cancelledBy: ctx.userId,
            cancelledAt: new Date(),
            // Пустой заказ ничего не стоит: ни еды, ни доставки — в отчёте
            // об отменах он не должен нести чужие деньги.
            subtotal: 0,
            discountTotal: 0,
            taxTotal: 0,
            deliveryFee: 0,
            total: 0,
            billRequestedAt: null,
            billAmount: null,
            updatedAt: new Date(),
          },
        });

        await this.journal.record(tx, ctx, {
          action: 'order.merged',
          order: { id: target.id, orderNumber: target.orderNumber },
          amount: source.total,
          details: { from: source.orderNumber, orderType: source.orderType },
        });
        await this.journal.record(tx, ctx, {
          action: 'order.merged',
          order: { id: source.id, orderNumber: source.orderNumber },
          amount: source.total,
          details: { into: target.orderNumber, orderType: source.orderType },
        });
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );

    // Статус целевого — по его строкам: могли приехать ещё не отправленные.
    await this.kitchen.syncOrderStatusFromItems(target.id);

    // Бумагу не отозвать: на тикетах исходного стоит его номер, и станциям,
    // которые его уже готовят, говорится, к какому заказу это нести.
    const stationIds = this.stationsCooking(source);
    if (stationIds.length > 0) {
      await this.kitchen.printMoveNotice(
        source,
        stationIds,
        { orderType: source.orderType as TicketOrderType },
        intoLabel,
      );
    }

    const merged = await this.findOwned(target.id, ctx.branchId);
    const gone = await this.findOwned(source.id, ctx.branchId);
    await this.notifyOrderChanged(gone, 'ORDER_UPDATED', gone);
    await this.notifyOrderChanged(merged, 'ORDER_UPDATED', merged);
    return merged;
  }

  /// Станции, у которых строки этого заказа уже на бумаге: им и говорить,
  /// куда теперь нести.
  private stationsCooking(order: {
    items: {
      printedAt: Date | null;
      cancelledAt: Date | null;
      kitchenStatus: string;
      kitchenStationId: string | null;
    }[];
  }): string[] {
    return order.items
      .filter((i) => i.printedAt && !i.cancelledAt && i.kitchenStatus !== 'CANCELLED')
      .map((i) => i.kitchenStationId)
      .filter((id): id is string => id !== null);
  }

  /// Курьеру уже отдали заказ. Перевести его в «с собой» или посадить за
  /// стол значит сказать кассе, что гость заберёт сам, пока еда едет по
  /// городу.
  private async assertNoCourierRun(order: { id: string; orderType: string }): Promise<void> {
    if (order.orderType !== 'DELIVERY') return;
    const run = await this.prisma.delivery.findUnique({ where: { orderId: order.id } });
    if (run && !['REJECTED', 'FAILED'].includes(run.status)) {
      httpFail(
        400,
        'A courier is already carrying this order — cancel the run first ' +
          '(POST /orders/:id/courier-returned)',
      );
    }
  }

  /**
   * Вынести часть заказа в новый заказ.
   *
   * Заказ ушедших гостей забыли закрыть, и новые гости за тем же столом
   * дозаказали поверх него — один счёт на две компании. Выбранные строки
   * (целые или частью количества) уходят в новый заказ, и у каждой компании
   * свой счёт.
   *
   * Новый заказ встаёт за свободный стол, если кассир его назвал, а иначе
   * остаётся за тем же столом как отделённый счёт (`split_from_order_id`).
   * Правило «один открытый заказ на стол» (`orders_one_active_per_table`,
   * одинаковое на боксе и в облаке) касается только основных счетов, поэтому
   * отделённый стоит рядом с основным, а дозаказы идут в основной. Без стола
   * остаётся только заказ, у которого стола не было. Автоуслуги — того стола,
   * за которым гости сидели (10% кабины не теряются оттого, что строка
   * переехала).
   *
   * Кухне ничего не печатается заново: строки переезжают со своими
   * отметками «напечатано», «готовится», «готово», «подано». Всё — одна
   * транзакция: номер, строки, услуги и пересчёт обоих заказов.
   */
  async splitOrder(
    ctx: RequestContext,
    orderId: string,
    dto: SplitOrderDto,
    /// Счёт гостя, который уходит раньше остальных: его доля времени, по
    /// желанию — его блюда. Блюд может не быть вовсе, и может не остаться ни
    /// одного у тех, кто играет дальше.
    guest?: { name: string; time: TimeLine[] },
  ) {
    const order = await this.findOwned(orderId, ctx.branchId);
    this.requireStatus(order, SPLITTABLE_STATUSES, 'Only a live order can be split');
    if (order.orderType === 'DELIVERY') {
      httpFail(400, 'A delivery cannot be split');
    }
    if (money(order.amountPaid).gt(0)) {
      httpFail(400, 'This order already has money on it — void the payment before splitting');
    }
    if (order.tableId) await this.assertWaiterAssignedToOrderTable(ctx, order.tableId);

    // Что берём: строки этого заказа, живые, не больше, чем в них есть.
    const live = order.items.filter((i) => i.cancelledAt === null && i.kitchenStatus !== 'CANCELLED');
    const byId = new Map(live.map((i) => [i.id, i]));
    const seen = new Set<string>();
    const picks: { item: (typeof live)[number]; quantity: number }[] = [];
    for (const line of dto.lines) {
      const item = byId.get(line.itemId);
      if (!item) httpFail(400, 'That dish is not on this order, or was cancelled');
      if (seen.has(line.itemId)) httpFail(400, 'The same dish is picked twice');
      seen.add(line.itemId);
      if (line.quantity > item!.quantity) {
        httpFail(400, `Only ${item!.quantity} of "${item!.nameSnapshot}" are on the order`);
      }
      picks.push({ item: item!, quantity: line.quantity });
    }
    const leftBehind = live.reduce((n, i) => n + i.quantity, 0) -
      picks.reduce((n, p) => n + p.quantity, 0);
    if (leftBehind <= 0 && !guest) {
      httpFail(400, 'Nothing would be left on this order — move the table instead');
    }

    // Куда: свободный стол, если назван.
    let target: { id: string; name: string } | null = null;
    if (dto.tableId) {
      if (order.orderType !== 'DINE_IN') httpFail(400, 'Only a dine-in order goes to a table');
      const table = await this.prisma.diningTable.findUnique({
        where: { id: dto.tableId },
        include: { hall: true },
      });
      if (!table || table.hall.branchId !== ctx.branchId) {
        httpFail(400, 'tableId does not belong to this branch');
      }
      if (table!.parentTableId) httpFail(400, 'That table is joined to another one');
      const busy = await this.prisma.order.count({
        where: { tableId: table!.id, orderStatus: { notIn: ['CLOSED', 'CANCELLED'] } },
      });
      if (busy > 0) httpFail(400, `"${table!.name}" already has an open bill`);
      target = { id: table!.id, name: table!.name };
    }

    // Без другого стола — за тем же столом, рядом с исходным (Lounge Bar,
    // 7 дек 2026: отделённый счёт «пропадал» со стола). Он помечен как
    // отделённый и не занимает место основного счёта стола: дозаказы
    // официанта и планшета по-прежнему идут в основной.
    const sameTable = !target && order.orderType === 'DINE_IN' && !!order.tableId;

    const shift = await this.prisma.shift.findFirst({
      where: { branchId: ctx.branchId, status: 'OPEN' },
    });
    if (!shift) httpFail(400, 'No open shift — open a shift before splitting an order');
    this.licence.assertNewOrdersOpen(shift!);

    const fromTable = order.tableId
      ? await this.prisma.diningTable.findUnique({
          where: { id: order.tableId },
          select: { name: true },
        })
      : null;
    const origin = fromTable
      ? `Отделён от №${order.orderNumber} (${fromTable.name})`
      : `Отделён от №${order.orderNumber}`;

    const newId = await this.prisma.$transaction(
      async (tx) => {
        const orderNumber = await this.nextOrderNumber(tx, shift!.id);
        const created = await tx.order.create({
          data: {
            tenantId: order.tenantId,
            branchId: order.branchId,
            shiftId: shift!.id,
            orderNumber,
            orderType: order.orderType,
            // Кому идёт доставка — как у исходного заказа.
            deliveryFeeToCafe: order.orderType === 'DELIVERY' ? (order.deliveryFeeToCafe ?? null) : null,
            tableId: target?.id ?? (sameTable ? order.tableId : null),
            splitFromOrderId: sameTable ? order.id : null,
            // Заказ живёт там же, где жил исходный: кухня его уже знает.
            orderStatus: order.orderStatus,
            sentAt: order.sentAt,
            readyAt: order.readyAt,
            servedAt: order.servedAt,
            customerName: guest?.name ?? order.customerName,
            customerPhone: guest ? null : order.customerPhone,
            note: target || sameTable ? origin : `${origin}. Без стола`,
            createdBy: ctx.userId,
            servedBy: order.servedBy,
          },
        });

        for (const { item, quantity } of picks) {
          if (quantity === item.quantity) {
            // Целиком — строка просто меняет заказ; её добавки и слоты едут с ней.
            await tx.orderItem.update({
              where: { id: item.id },
              data: { orderId: created.id },
            });
            continue;
          }
          // Частью — строка делится надвое.
          const rest = item.quantity - quantity;
          await tx.orderItem.update({
            where: { id: item.id },
            data: {
              quantity: rest,
              totalPrice: round2(money(item.unitPrice).mul(rest)),
              billedQuantity: Math.min(item.billedQuantity, rest),
            },
          });
          await this.copyItemInto(tx, item, created.id, quantity);
        }

        // Процентные услуги исходного заказа — скидка «минус 10%», ручной
        // сервис — относятся к еде, а не к компании: идут и в новый заказ.
        // Фиксированные остаются, где были.
        const percent = await tx.orderServiceCharge.findMany({
          where: { orderId: order.id, chargeType: 'PERCENT' },
        });
        for (const s of percent) {
          await tx.orderServiceCharge.create({
            data: {
              orderId: created.id,
              serviceChargeId: s.serviceChargeId,
              nameSnapshot: s.nameSnapshot,
              nameRuSnapshot: s.nameRuSnapshot,
              nameTmSnapshot: s.nameTmSnapshot,
              nameTrSnapshot: s.nameTrSnapshot,
              direction: s.direction,
              chargeType: s.chargeType,
              amount: s.amount,
              createdBy: s.createdBy,
            },
          });
        }
        // Автоуслуги — того стола, куда встал заказ, или того, за которым
        // гости сидели, если стола нет.
        // Уходящему гостю — нет: проценты он получил выше, а твёрдая плата за
        // стол остаётся тем, кто за ним сидит.
        if (!guest) {
          await this.attachAutoServices(
            {
              id: created.id,
              branchId: order.branchId,
              orderType: order.orderType,
              tableId: target?.id ?? order.tableId,
            },
            tx,
          );
        }
        for (const line of guest?.time ?? []) await this.writeTimeLine(tx, ctx, created.id, line);

        await this.recomputeTotalsIn(tx, order.id);
        await this.recomputeTotalsIn(tx, created.id);
        return created.id;
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );

    // Статус каждого — по его строкам: у исходного могли уехать все
    // готовящиеся блюда.
    await this.kitchen.syncOrderStatusFromItems(order.id);
    await this.kitchen.syncOrderStatusFromItems(newId);
    if (target) await this.tables.markOccupied(target.id);

    const source = await this.findOwned(order.id, ctx.branchId);
    const split = await this.findOwned(newId, ctx.branchId);
    await this.notifyOrderChanged(source, 'ORDER_UPDATED', source);
    await this.notifyOrderChanged(split, 'ORDER_UPDATED', split);
    return { source, split };
  }

  /// Копия строки заказа с другим количеством — со всеми добавками, слотами
  /// комбо и их опциями, и с теми же кухонными отметками.
  private async copyItemInto(
    tx: Prisma.TransactionClient,
    item: Prisma.OrderItemGetPayload<{
      include: { extras: true; comboSlots: { include: { options: { include: { extras: true } } } } };
    }>,
    orderId: string,
    quantity: number,
  ) {
    await tx.orderItem.create({
      data: {
        orderId,
        itemType: item.itemType,
        dishId: item.dishId,
        comboId: item.comboId,
        kitchenStationId: item.kitchenStationId,
        nameSnapshot: item.nameSnapshot,
        nameRuSnapshot: item.nameRuSnapshot,
        nameTmSnapshot: item.nameTmSnapshot,
        priceSnapshot: item.priceSnapshot,
        imageIdSnapshot: item.imageIdSnapshot,
        quantity,
        unitPrice: item.unitPrice,
        totalPrice: round2(money(item.unitPrice).mul(quantity)),
        note: item.note,
        kitchenStatus: item.kitchenStatus,
        kitchenStartedAt: item.kitchenStartedAt,
        kitchenReadyAt: item.kitchenReadyAt,
        served: item.served,
        servedAt: item.servedAt,
        roundNumber: item.roundNumber,
        billedQuantity: Math.max(0, item.billedQuantity - (item.quantity - quantity)),
        sortOrder: item.sortOrder,
        lockedAt: item.lockedAt,
        printedAt: item.printedAt,
        cancelRequestedAt: item.cancelRequestedAt,
        cancelRequestedBy: item.cancelRequestedBy,
        createdAt: item.createdAt,
        variantId: item.variantId,
        variantName: item.variantName,
        variantNameRu: item.variantNameRu,
        variantNameTm: item.variantNameTm,
        variantNameTr: item.variantNameTr,
        variantPriceDelta: item.variantPriceDelta,
        extras: {
          create: item.extras.map((e) => ({
            extraId: e.extraId,
            nameSnapshot: e.nameSnapshot,
            nameRuSnapshot: e.nameRuSnapshot,
            nameTmSnapshot: e.nameTmSnapshot,
            priceDelta: e.priceDelta,
          })),
        },
        comboSlots: {
          create: item.comboSlots.map((slot) => ({
            comboSlotId: slot.comboSlotId,
            nameSnapshot: slot.nameSnapshot,
            nameRuSnapshot: slot.nameRuSnapshot,
            nameTmSnapshot: slot.nameTmSnapshot,
            options: {
              create: slot.options.map((o) => ({
                dishId: o.dishId,
                nameSnapshot: o.nameSnapshot,
                nameRuSnapshot: o.nameRuSnapshot,
                nameTmSnapshot: o.nameTmSnapshot,
                priceDelta: o.priceDelta,
                pick: o.pick,
                extras: {
                  create: o.extras.map((e) => ({
                    extraId: e.extraId,
                    nameSnapshot: e.nameSnapshot,
                    nameRuSnapshot: e.nameRuSnapshot,
                    nameTmSnapshot: e.nameTmSnapshot,
                    priceDelta: e.priceDelta,
                  })),
                },
              })),
            },
          })),
        },
      },
    });
  }

  /**
   * Перевести заказ между «с собой», доставкой и «Персоналом» — или со стола
   * в любой из них.
   *
   * Гость передумал забирать сам, или наоборот — приехал за тем, что просил
   * привезти. Тип заказа писался один раз, при создании, и поменять его было
   * нечем: кассиру оставалось отменить заказ и набрать его заново, потеряв
   * номер, время и то, что кухня уже готовит.
   *
   * Стоимость доставки не задаётся здесь: её пересчитает `recomputeTotals`
   * по цене филиала и сумме блюд — та же арифметика, что при создании, и с
   * той же бесплатной доставкой от порога. Оттуда же приходит и отмена
   * напечатанного счёта: бумага в руке кассира не должна расходиться с
   * суммой, которая только что изменилась.
   */
  async changeOrderType(ctx: RequestContext, orderId: string, dto: ChangeOrderTypeDto) {
    const order = await this.findOwned(orderId, ctx.branchId);
    this.requireStatus(order, APPENDABLE_STATUSES, 'Order is closed');
    await this.assertCanEditOrder(ctx, order);

    // Со стола — тоже (8 дек 2026): гости решили забрать с собой, или
    // оказалось, что это свои. Стол освобождается; отделённые счета, если
    // они были, остаются за ним.
    const fromTable = order.orderType === 'DINE_IN' && !!order.tableId;
    if (fromTable) await this.assertWaiterAssignedToOrderTable(ctx, order.tableId);
    if (order.orderType === dto.orderType) {
      httpFail(400, 'The order is already of that kind');
    }

    // Деньги уже лежат против суммы, которая сейчас изменится: доставка либо
    // уйдёт из счёта, либо в него придёт, услуги места сменятся. Разбираться
    // с этим надо до смены типа — вернуть курьерские или провести возврат.
    if (money(order.amountPaid).gt(0)) {
      httpFail(
        400,
        'This order has been paid for — give the money back first; the total is about to change',
      );
    }

    await this.assertNoCourierRun(order);

    const address = (dto.deliveryAddress ?? order.deliveryAddress ?? '').trim();
    if (dto.orderType === 'DELIVERY' && address.length === 0) {
      httpFail(400, 'A delivery needs an address');
    }

    const fromName = fromTable
      ? (
          await this.prisma.diningTable.findUnique({
            where: { id: order.tableId! },
            select: { name: true },
          })
        )?.name ?? null
      : null;
    const from = await this.placementOf(order);
    const to: Placement = { orderType: dto.orderType, tableId: null, hallId: null };
    // Район — только у доставки: снятый с заказа, он и отзывает курьера службы.
    const region =
      dto.orderType === 'DELIVERY' && dto.deliveryRegionId != null
        ? await regionOnOrder(this.prisma, order.branchId, dto.deliveryRegionId, order.customerPhone)
        : order.deliveryRegionId != null
          ? NO_REGION
          : null;
    // Кому идёт доставка (12 дек 2026): ставшая доставкой берёт снимок
    // настройки филиала, как новая; переставшая — NULL.
    const deliveryFeeToCafe =
      dto.orderType === 'DELIVERY' ? await branchTakesDeliveryFee(this.prisma, order.branchId) : null;

    await this.prisma.$transaction(async (tx) => {
      await tx.order.update({
        where: { id: order.id },
        data: {
          orderType: dto.orderType,
          deliveryFeeToCafe,
          // Адрес остаётся при заказе, даже когда его забирают сами: это то,
          // что гость продиктовал, и обратный перевод не должен спрашивать его
          // заново. На тикете и в чеке адрес печатается по типу заказа.
          //
          // Цена поездки, поставленная руками, остаётся тем же порядком: на
          // «с собой» пересчёт её просто не считает, а вернувшаяся доставка
          // едет по тому же адресу за ту же цену, которую кассир уже назвал.
          deliveryAddress: address.length > 0 ? address : null,
          ...region,
          // Заказ без стола стола не держит.
          ...(order.tableId ? { tableId: null, splitFromOrderId: null } : {}),
        },
      });
      await this.reseatAutoServices(tx, order, from, to);
    });
    // Снимает или начисляет доставку и гасит отпечатанный счёт, если сумма
    // поехала.
    await this.recomputeTotals(order.id);

    if (fromTable) {
      // Кухня несла это на стол — теперь в пакет или сотрудникам.
      const stationIds = this.stationsCooking(order);
      if (stationIds.length > 0 && fromName) {
        await this.kitchen.printMoveNotice(order, stationIds, fromName, {
          orderType: dto.orderType,
        });
      }
      await this.tables.releaseIfNoActiveOrders(order.tableId!);
    }

    const changed = await this.findOwned(order.id, ctx.branchId);
    await this.journal.recordAfter(ctx, {
      action: 'order.type_changed',
      order: { id: changed.id, orderNumber: changed.orderNumber },
      details: { from: order.orderType, to: dto.orderType, ...(fromName ? { table: fromName } : {}) },
    });
    await this.notifyOrderChanged(changed, 'ORDER_UPDATED', changed);
    return changed;
  }

  /// Поправить то, что гость продиктовал: имя, телефон, адрес, цену
  /// поездки, заметку.
  ///
  /// Касса умела менять в живом заказе всё, кроме этого: блюда дописать,
  /// строку уменьшить, тип переключить, стол поменять — а адрес доставки
  /// нет. Гость, передумавший, куда везти, стоил отмены заказа и набора
  /// его заново, вместе с потерянным номером и уже отпечатанными тикетами.
  ///
  /// Поле, которого нет в запросе, не трогают: касса шлёт только то, что
  /// кассир действительно исправил. Пустая строка — «сотри».
  async updateOrderDetails(
    ctx: RequestContext,
    orderId: string,
    dto: UpdateOrderDetailsDto,
  ) {
    const order = await this.findOwned(orderId, ctx.branchId);
    this.requireStatus(order, APPENDABLE_STATUSES, 'Order is closed for changes');
    await this.assertCanEditOrder(ctx, order);
    await this.assertMayEditItems(ctx, order);

    const isDelivery = order.orderType === 'DELIVERY';

    const address = dto.deliveryAddress?.trim();
    if (isDelivery && address !== undefined && address.length === 0) {
      httpFail(400, 'A delivery needs an address');
    }

    // Цена поездки есть только у доставки. Ставить её на «с собой» нечему:
    // пересчёт её там не читает, а в заказе остался бы след разговора,
    // которого не было.
    if (dto.deliveryFee !== undefined && !isDelivery) {
      httpFail(400, 'Only a delivery has a price for the trip');
    }
    // Кому идёт плата за доставку — тоже только у доставки (12 дек 2026).
    if (dto.deliveryFeeToCafe !== undefined && !isDelivery) {
      httpFail(400, 'Only a delivery has a delivery fee to give to the cafe or the couriers');
    }

    const regionId = dto.deliveryRegionId;
    if (regionId != null && !isDelivery) httpFail(400, 'Only a delivery has a district');
    // Еда уже едет: курьер вёз её по прежней цене и в прежний район.
    if (regionId !== undefined) await this.assertNoCourierRun(order);
    // Заказ гостя из приложения: дверь стоит на карте, по ней служба и считает.
    if (regionId != null && order.deliveryLat != null) {
      httpFail(400, 'The guest marked the door on the map — the district comes from it');
    }
    // Останется ли заказ за службой после этой правки.
    const byService = isDelivery && (regionId === undefined ? order.deliveryRegionId != null : regionId !== null);
    if (byService && (dto.deliveryFee !== undefined || dto.deliveryFeeToCafe !== undefined)) {
      httpFail(400, 'The courier service sets the delivery price for this district');
    }
    if (byService && dto.customerPhone !== undefined) assertPhoneForCourier(dto.customerPhone);

    const data: Prisma.OrderUpdateInput = {};
    if (regionId != null) {
      Object.assign(data, await regionOnOrder(this.prisma, order.branchId, regionId, dto.customerPhone ?? order.customerPhone));
    } else if (regionId === null && order.deliveryRegionId != null) {
      Object.assign(data, NO_REGION, { deliveryFeeToCafe: await branchTakesDeliveryFee(this.prisma, order.branchId) });
    }
    if (dto.customerName !== undefined) {
      data.customerName = dto.customerName.trim() || null;
    }
    if (dto.customerPhone !== undefined) {
      data.customerPhone = dto.customerPhone.trim() || null;
    }
    if (address !== undefined) {
      data.deliveryAddress = address.length > 0 ? address : null;
    }
    if (dto.note !== undefined) {
      data.note = dto.note.trim() || null;
    }
    // Цену держит своя колонка, а `deliveryFee` — то, что платят. Пересчёт
    // ниже читает пару и сам решает про порог бесплатной доставки, когда
    // своей цены нет.
    if (dto.deliveryFee !== undefined) {
      data.deliveryFeeOverride = dto.deliveryFee == null ? null : money(dto.deliveryFee);
    }
    if (dto.scheduledFor !== undefined) {
      data.scheduledFor = dto.scheduledFor ? new Date(dto.scheduledFor) : null;
    }
    // Кассир переключает, кому идёт доставка этого заказа: те же двери и тот
    // же пересчёт, что у цены поездки. Меняет, сколько сдаёт курьер
    // (courierDue) и что идёт в выручку и в ящик.
    if (dto.deliveryFeeToCafe !== undefined) {
      data.deliveryFeeToCafe = dto.deliveryFeeToCafe;
    }

    if (Object.keys(data).length === 0) return order;

    await this.prisma.order.update({ where: { id: order.id }, data });
    // Адрес мог увести заказ за порог бесплатной доставки, а своя цена —
    // переписать её целиком. И то и другое меняет счёт.
    await this.recomputeTotals(order.id);

    // Новое время: заказ, который кухня ещё не получила, ждёт его — или
    // уходит сейчас, если до него меньше получаса.
    if (dto.scheduledFor !== undefined && !order.sentAt) this.autoPrint.schedule(order.id);

    const changed = await this.findOwned(order.id, ctx.branchId);
    await this.journal.recordAfter(ctx, {
      action: 'order.details_changed',
      order: { id: changed.id, orderNumber: changed.orderNumber },
      details: { fields: Object.keys(data) },
    });
    await this.notifyOrderChanged(changed, 'ORDER_UPDATED', changed);
    return changed;
  }

  async requestItemCancel(
    ctx: RequestContext,
    orderId: string,
    itemId: string,
    dto: RequestItemCancelDto,
  ) {
    const order = await this.findOwned(orderId, ctx.branchId);
    this.requireStatus(
      order,
      APPENDABLE_STATUSES,
      'Order is closed — nothing left to cancel',
    );
    await this.assertWaiterAssignedToOrderTable(ctx, order.tableId);

    const item = order.items.find((i) => i.id === itemId);
    if (!item) throw new NotFoundException('Order item not found');
    if (item.cancelledAt) httpFail(400, 'This line is already cancelled');
    if (item.cancelRequestedAt) {
      httpFail(400, 'This line is already waiting for a cashier');
    }
    await this.assertWaiterMayCancel(ctx, item);

    // Убранное официантом блюдо сразу уходит со счёта (правка Lounge Bar,
    // 6 дек 2026). Раньше строка висела в счёте, пока кассир не решит
    // «брать с гостя или нет», — и гость видел в итоге блюдо, которое ему
    // уже не несут. Теперь строка снята и не оплачивается; поля запроса
    // остаются, чтобы касса видела, кто и почему убрал. «Всё равно взять»
    // за уже приготовленное — отдельное действие кассира
    // ([settleItemCancel] с chargeGuest: true), не по умолчанию.
    const now = new Date();
    await this.prisma.orderItem.update({
      where: { id: itemId },
      data: {
        cancelRequestedAt: now,
        cancelRequestedBy: ctx.userId,
        cancelledAt: now,
        cancelledBy: ctx.userId,
        chargeGuest: false,
        cancelReason: dto.reason,
        cancelNote: dto.note,
      },
    });

    // Only worth a ticket if the kitchen ever saw it.
    if (item.printedAt) {
      await this.kitchen.printCancelTicket(order, item, dto.reason, dto.note);
    }

    await this.recomputeTotals(orderId);
    const updated = await this.findOwned(orderId, ctx.branchId);
    await this.journal.recordAfter(ctx, {
      action: 'item.cancel_requested',
      order: { id: updated.id, orderNumber: updated.orderNumber },
      amount: item.totalPrice,
      details: { item: briefItems([item])[0], reason: dto.reason, note: dto.note ?? null },
    });
    await this.notifyOrderChanged(updated, 'ORDER_ITEM_CANCEL_REQUESTED', {
      ...updated,
      ...changedItem(item),
    });
    return updated;
  }

  /// A cashier settles a refusal: the line comes off the order, and they say
  /// whether the guest still pays for it.
  async settleItemCancel(
    ctx: RequestContext,
    orderId: string,
    itemId: string,
    dto: SettleItemCancelDto,
  ) {
    const order = await this.findOwned(orderId, ctx.branchId);
    this.requireStatus(
      order,
      APPENDABLE_STATUSES,
      'Order is closed — nothing left to cancel',
    );

    const item = order.items.find((i) => i.id === itemId);
    if (!item) throw new NotFoundException('Order item not found');

    // Строку уже снял официант — со счёта она ушла сама. Кассир здесь
    // только решает, брать ли с гостя за уже приготовленное: меняется
    // chargeGuest, кухне второй стоп-талон не нужен.
    if (item.cancelledAt && item.cancelRequestedAt) {
      await this.prisma.orderItem.update({
        where: { id: itemId },
        data: {
          chargeGuest: dto.chargeGuest,
          cancelReason: dto.reason ?? item.cancelReason ?? 'OTHER',
          cancelNote: dto.note ?? item.cancelNote,
        },
      });
      await this.recomputeTotals(orderId);
      const updated = await this.findOwned(orderId, ctx.branchId);
      await this.notifyOrderChanged(updated, 'ORDER_ITEM_CANCELLED', {
        ...updated,
        ...changedItem(item),
      });
      return updated;
    }
    if (item.cancelledAt) httpFail(400, 'This line is already cancelled');

    await this.prisma.orderItem.update({
      where: { id: itemId },
      data: {
        cancelledAt: new Date(),
        cancelledBy: ctx.userId,
        chargeGuest: dto.chargeGuest,
        cancelReason: dto.reason ?? item.cancelReason ?? 'OTHER',
        cancelNote: dto.note ?? item.cancelNote,
      },
    });

    // A cashier can take a line off without a waiter having asked; the
    // kitchen still needs telling.
    if (item.printedAt && !item.cancelRequestedAt) {
      await this.kitchen.printCancelTicket(
        order,
        item,
        dto.reason ?? 'OTHER',
        dto.note,
      );
    }

    await this.recomputeTotals(orderId);
    const updated = await this.findOwned(orderId, ctx.branchId);
    await this.journal.recordAfter(ctx, {
      action: 'item.cancelled',
      order: { id: updated.id, orderNumber: updated.orderNumber },
      amount: item.totalPrice,
      details: {
        item: briefItems([item])[0],
        reason: dto.reason ?? item.cancelReason ?? 'OTHER',
        note: dto.note ?? item.cancelNote ?? null,
        chargeGuest: dto.chargeGuest,
      },
    });
    await this.notifyOrderChanged(updated, 'ORDER_ITEM_CANCELLED', {
      ...updated,
      ...changedItem(item),
    });
    return updated;
  }

  /// A cashier turns down a refusal — the guest pays and the dish stands.
  ///
  /// The stop ticket has already gone to the kitchen by this point, so this
  /// clears the request rather than undoing it; whoever decided has to tell
  /// the kitchen to carry on.
  ///
  /// Строку, которую официант уже снял со счёта, это возвращает в счёт.
  /// Строку, снятую самим кассиром (без запроса официанта), — нет.
  async rejectItemCancel(ctx: RequestContext, orderId: string, itemId: string) {
    const order = await this.findOwned(orderId, ctx.branchId);
    const item = order.items.find((i) => i.id === itemId);
    if (!item) throw new NotFoundException('Order item not found');
    if (!item.cancelRequestedAt) {
      if (item.cancelledAt) httpFail(400, 'This line is already cancelled');
      httpFail(400, 'Nothing was requested for this line');
    }
    if (item.cancelledAt) {
      this.requireStatus(order, APPENDABLE_STATUSES, 'Order is closed for changes');
    }

    await this.prisma.orderItem.update({
      where: { id: itemId },
      data: {
        cancelRequestedAt: null,
        cancelRequestedBy: null,
        cancelledAt: null,
        cancelledBy: null,
        chargeGuest: false,
        cancelReason: null,
        cancelNote: null,
      },
    });
    if (item.cancelledAt) await this.recomputeTotals(orderId);

    const updated = await this.findOwned(orderId, ctx.branchId);
    await this.journal.recordAfter(ctx, {
      action: 'item.cancel_rejected',
      order: { id: updated.id, orderNumber: updated.orderNumber },
      details: { item: briefItems([item])[0] },
    });
    await this.notifyOrderChanged(updated, 'ORDER_UPDATED', updated);
    return updated;
  }

  /// Waiter marks a line delivered to the guest (or undoes it). Independent of
  /// money and of the kitchen cook status — no totals recompute.
  async setItemServed(ctx: RequestContext, orderId: string, itemId: string, dto: SetItemServedDto) {
    const order = await this.findOwned(orderId, ctx.branchId);
    this.requireStatus(order, SERVEABLE_STATUSES, 'Order is not in service — cannot mark items served');

    const item = order.items.find((i) => i.id === itemId);
    if (!item) throw new NotFoundException('Order item not found');

    await this.prisma.orderItem.update({
      where: { id: itemId },
      data: { served: dto.served, servedAt: dto.served ? new Date() : null },
    });
    await this.syncServedFromItems(order.id);
    const updated = await this.findOwned(order.id, ctx.branchId);
    await this.notifyOrderChanged(updated, 'ORDER_UPDATED', updated);
    return updated;
  }

  async sendToKitchen(ctx: RequestContext, orderId: string) {
    const order = await this.findOwned(orderId, ctx.branchId);
    this.requireStatus(order, ['OPEN'], 'Order must be OPEN (with at least one item) to send to kitchen');
    if (order.items.length === 0) {
      httpFail(400, 'Cannot send an empty order to the kitchen');
    }

    const updated = await this.prisma.order.update({
      where: { id: order.id },
      data: { orderStatus: 'SENT_TO_KITCHEN', sentAt: new Date() },
      include: ORDER_INCLUDE,
    });

    // Fire-and-forget — a printer being offline should never block the
    // order transition the waiter/cashier is waiting on.
    this.kitchen.printOrderTickets(updated).catch(() => undefined);

    await this.journal.recordAfter(ctx, {
      action: 'order.sent_to_kitchen',
      order: { id: updated.id, orderNumber: updated.orderNumber },
    });
    await this.notifyOrderChanged(updated, 'ORDER_UPDATED', updated);
    return updated;
  }

  /// Prints the guest's bill and records that it was asked for.
  ///
  /// Closing an order is two moves at the counter — the bill comes out, the
  /// guest looks at it, then they pay — and this is the first. Recording it
  /// means a second waiter will not print the same bill again, and the
  /// cashier can see the table is settling up.
  ///
  /// Printing is best-effort, exactly like a kitchen ticket: a branch with no
  /// receipt printer wired up still gets the request recorded, so the demo (or
  /// a cafe whose printer is out of paper) is not stuck.
  /// Which lines go on this bill, and what it comes to.
  ///
  /// Omitting the selection bills the whole order, which is what most bills
  /// are. A table splitting it sends the lines one party is paying for; the
  /// rest stays on the order for the next paper.
  ///
  /// The discount is shared out in proportion rather than recomputed: a
  /// promotion attaches to the order as a whole, and re-running the engine on
  /// a subset could hand a table more off than the order ever earned. Service
  /// is charged on this bill's own food, and delivery only when the whole
  /// order is on the paper — half a delivery is not a thing.
  private selectBillLines(
    order: Awaited<ReturnType<OrdersService['findOwned']>>,
    lines: BillLineDto[] | undefined,
    /// The promotions on this order and the lines each took its money off.
    /// A bill for part of an order carries the discounts of the dishes on it,
    /// not a slice of the order's discount by weight of money.
    applied: AppliedPromotion[],
  ) {
    const billable = order.items.filter(isBillable);
    const byId = new Map(billable.map((i) => [i.id, i]));

    const chosen: { item: (typeof billable)[number]; quantity: number }[] = [];
    if (!lines || lines.length === 0) {
      for (const item of billable) chosen.push({ item, quantity: item.quantity });
    } else {
      const seen = new Set<string>();
      for (const line of lines) {
        const item = byId.get(line.itemId);
        if (!item) {
          httpFail(400, 'That dish is not on this order, or is not being charged for');
        }
        if (seen.has(line.itemId)) {
          httpFail(400, 'The same dish is on this bill twice');
        }
        seen.add(line.itemId);
        if (line.quantity > item!.quantity) {
          httpFail(
            400,
            `Only ${item!.quantity} of "${item!.nameSnapshot}" are on the order`,
          );
        }
        chosen.push({ item: item!, quantity: line.quantity });
      }
    }

    // Пусто бывает законно: счёт за одно время игры, без единого блюда.
    // Выбранные вручную строки — другое дело: там пусто значит ошибку.
    if (chosen.length === 0 && (lines?.length ?? 0) === 0 && order.serviceCharges.length === 0) {
      httpFail(400, 'There is nothing to bill for');
    }
    if (chosen.length === 0 && (lines?.length ?? 0) > 0) {
      httpFail(400, 'There is nothing to bill for');
    }

    const subtotal = round2(
      sumMoney(chosen.map((c) => round2(money(c.item.unitPrice).mul(c.quantity)))),
    );

    const orderSubtotal = money(order.subtotal);
    const whole = subtotal.equals(orderSubtotal);
    const discountTotal = whole
      ? money(order.discountTotal)
      : billDiscount({
          chosen: chosen.map((c) => ({
            itemId: c.item.id,
            quantity: c.quantity,
            lineQuantity: c.item.quantity,
          })),
          applied,
          billSubtotal: subtotal,
          orderSubtotal,
          orderDiscountTotal: money(order.discountTotal),
        });

    const taxPercent = order.taxPercent ?? 0;
    const deliveryFee =
      whole && order.orderType === 'DELIVERY' ? money(order.deliveryFee) : ZERO;
    // Charged once, on the bill that settles the order. Splitting it between
    // guests would be arithmetic nobody asked for — the table was booked by
    // one of them.
    const bookingFee = whole ? money(order.bookingFee) : ZERO;

    // Услуги филиала на этой бумаге.
    //
    // Процентная следует за едой этого счёта, как и процент за обслуживание:
    // стол, который платит за половину заказа, получает половину «минус 20%».
    // Услуга суммой — только на бумаге, которая закрывает заказ целиком, по
    // той же причине, по какой так считается плата за бронь: половины
    // VIP-комнаты не бывает.
    //
    // Без этого счёт печатался без них вовсе: гостю с VIP-комнатой за 200
    // выдавали бумагу на стоимость еды, а в кассе заказ числился на 200
    // больше.
    const taxable = subtotal.sub(discountTotal);
    // Время стола попадает в базу процента на бумаге за весь заказ — на ней
    // же оно и оплачивается. Печатая один круг еды, кассир игру не делит.
    // Та же база, что у пересчёта заказа (`priceOrder`): без неё «минус 20%»
    // снимал со времени на экране кассы и не снимал на бумаге, и чек
    // расходился с заказом (Расул, 18 дек 2026).
    const timeNet = whole
      ? order.serviceCharges.reduce((acc, sc) => {
          if (!sc.tableSessionId) return acc;
          const amount = money(sc.amount);
          return sc.direction === 'DISCOUNT' ? acc.sub(amount) : acc.add(amount);
        }, ZERO)
      : ZERO;
    const percentBase = round2(taxable.add(timeNet.lt(0) ? ZERO : timeNet));
    const serviceCharge = round2(percentBase.mul(taxPercent).div(100));
    // «По закупочной» считает сам пересчёт заказа (себестоимость техкарт),
    // и записанный итог строк — единственная верная цифра. Целый счёт берёт
    // её как есть, часть счёта — долю по еде.
    const atCost = order.serviceCharges.some((sc) => sc.atCost);
    const services = order.serviceCharges
      .map((sc) => ({
        row: sc,
        amount: atCost
          ? whole
            ? money(sc.total)
            : orderSubtotal.gt(0)
              ? round2(money(sc.total).mul(subtotal).div(orderSubtotal))
              : ZERO
          : sc.chargeType === 'PERCENT'
            ? round2(percentBase.mul(money(sc.amount)).div(100))
            : whole
              ? money(sc.amount)
              : ZERO,
      }))
      .filter((sc) => sc.amount.gt(0));

    const serviceCharges = round2(
      sumMoney(services.filter((s) => s.row.direction !== 'DISCOUNT').map((s) => s.amount)),
    );
    const serviceDiscounts = round2(
      sumMoney(services.filter((s) => s.row.direction === 'DISCOUNT').map((s) => s.amount)),
    );

    let total = round2(
      subtotal
        .sub(discountTotal)
        .add(serviceCharge)
        .add(deliveryFee)
        .add(bookingFee)
        .add(serviceCharges)
        .sub(serviceDiscounts),
    );
    if (total.lt(0)) total = ZERO;

    return {
      lines: chosen,
      subtotal,
      discountTotal,
      serviceCharge,
      deliveryFee,
      bookingFee,
      services,
      total,
      isWholeOrder: whole,
    };
  }

  async requestBill(
    ctx: RequestContext,
    orderId: string,
    dto: RequestBillDto = {},
  ) {
    const order = await this.findOwned(orderId, ctx.branchId);
    // A cancelled order has no bill to give. A closed one has been paid, and
    // the guest who walks back for the paper they did not take — or a
    // takeaway bag that left without one — gets a copy: the same paper, and
    // nothing about the order moves (Lounge Bar, 6 Dec 2026: «не могу
    // напечатать чек второй раз, заказ закрыт»).
    if (order.orderStatus === 'CANCELLED') {
      httpFail(400, 'This order is already closed');
    }
    const copyOnly = order.orderStatus === 'CLOSED';
    // Времени в счёте ещё нет — гость получил бы бумагу на одну еду.
    if (!copyOnly) await this.assertNoRunningGame(order.id);
    // Счёт бильярдного стола часто состоит из одного времени: компания
    // отыграла час и ушла, ничего не заказав. Пока бумагу давали только за
    // еду, кассир не мог напечатать такой счёт вовсе (Расул, 15 дек 2026).
    if (order.items.length === 0 && order.serviceCharges.length === 0) {
      httpFail(400, 'There is nothing to bill for');
    }

    const billableNow = order.items.filter(isBillable);
    const { applied } = await this.evaluatePromotions(this.prisma, {
      orderId: order.id,
      branchId: order.branchId,
      billable: billableNow,
      subtotal: money(order.subtotal),
    });
    const selection = this.selectBillLines(order, dto.lines, applied);
    const lineOffers = offersByLine(applied);

    // The two names the bill carries. One query for both: at a counter the
    // waiter and the cashier are often the same person, and the set collapses.
    const staffIds = [
      ...new Set(
        [ctx.userId, order.servedBy].filter(
          (id): id is string => typeof id === 'string',
        ),
      ),
    ];

    const [branch, table, staff, promotions] = await Promise.all([
      this.prisma.branch.findUniqueOrThrow({ where: { id: ctx.branchId } }),
      order.tableId
        ? this.prisma.diningTable.findUnique({ where: { id: order.tableId } })
        : Promise.resolve(null),
      this.prisma.user.findMany({
        where: { id: { in: staffIds } },
        select: { id: true, username: true },
      }),
      // What the money came off for, under the name each promotion had when it
      // applied. On a split bill the ledger covers the whole order while the
      // discount does not, and bill-discounts.ts falls back to one plain line
      // rather than printing names that overstate what this guest got.
      // Whole rows, deliberately: the paper needs every name the promotion
      // had, and a column list here is a second place to forget one. There is
      // nothing on this row a bill may not see.
      this.prisma.orderPromotion.findMany({
        where: { orderId: order.id },
        orderBy: { appliedAt: 'asc' },
      }),
    ]);

    const nameOf = (id: string | null | undefined) =>
      staff.find((u) => u.id === id)?.username ?? null;

    // The till's own printer when it named one, else the branch's default.
    const target = await receiptTarget(this.prisma, ctx.branchId, dto.printerId);
    const paperWidth = target?.paperWidth ?? branch.receiptPaperWidth;

    // The bill prints in the receipt printer's language, which is the
    // counter's, not whatever the console happens to be set to.
    const printerLang = target?.language ?? branch.receiptPrinterLanguage;
    const lang = isTicketLang(printerLang) ? printerLang : 'en';

    const receipt = buildReceipt({
      branchName: branch.name,
      orderNumber: order.orderNumber,
      lang,
      paperWidth,
      tableLabel: table?.name,
      // The courier needs a number to call from the door; a dine-in guest does
      // not need their own phone printed back at them.
      customerPhone: order.orderType === 'DELIVERY' ? order.customerPhone : null,
      // Which of the two names this kind of order gets, and why, is in
      // bill-staff.ts.
      ...billStaff({
        orderType: order.orderType,
        servedByName: nameOf(order.servedBy),
        billedByName: nameOf(ctx.userId),
      }),
      // A written-off dish is not on the bill, so it is not on the paper
      // either — a guest reading a line they are not paying for would ask.
      items: selection.lines.map(({ item: i, quantity }) => ({
        // The size is part of what the guest is paying for: a bill reading
        // "Pizza 120" next to a menu where the small one is 80 reads as an
        // overcharge until somebody explains it. In the receipt printer's
        // own language, like everything else on the paper.
        name: portionOn(named(i, lang), i, lang),
        quantity,
        unitPrice: i.unitPrice.toFixed(2),
        totalPrice: round2(money(i.unitPrice).mul(quantity)).toFixed(2),
        // What each offer took off this dish, by its own name. Scaled to the
        // part of the line on this paper: a table splitting a bill takes the
        // discount of the dishes it is paying for, not a share of the order's
        // by weight of money.
        discounts: (lineOffers.get(i.id) ?? [])
          .map((off) => ({
            label: named(off.promotion, lang),
            amount: round2(off.amount.mul(quantity).div(i.quantity)).toFixed(2),
          }))
          .filter((off) => Number(off.amount) > 0),
        details: [
          ...i.extras.map((e) => `+ ${named(e, lang)}`),
          ...i.comboSlots.flatMap((slot) =>
            slot.options.flatMap((o) => [
              `${named(slot, lang)}: ${named(o, lang)}`,
              // An extra chosen inside a combo is charged like any other, so
              // a guest checking the bill has to be able to see it.
              ...o.extras.map((e) => `  + ${named(e, lang)}`),
            ]),
          ),
        ],
      })),
      deliveryAddress: addressWithRegion(order),
      deliveryFee: selection.deliveryFee.toFixed(2),
      bookingFee: selection.bookingFee.toFixed(2),
      subtotal: selection.subtotal.toFixed(2),
      discountTotal: selection.discountTotal.toFixed(2),
      // Spread, for the same reason: the row carries all three names and the
      // printer chooses between them, so naming the fields here would only
      // create a list that can fall behind the row. Money is the one thing
      // that has to change shape — the paper wants it as text.
      promotions: promotions.map((p) => ({
        ...p,
        discountAmount: p.discountAmount.toFixed(2),
      })),
      serviceCharge: selection.serviceCharge.toFixed(2),
      serviceChargePercent: order.taxPercent ?? 0,
      // Каждая услуга своей строкой, со своим названием и знаком: гость,
      // читающий бумагу, не должен выводить «VIP-комната» из того, что итог
      // на 200 больше еды.
      services: selection.services.map(({ row, amount }) => ({
        label:
          row.chargeType === 'PERCENT'
            ? `${named(row, lang)} ${Number(row.amount)}%`
            : named(row, lang),
        amount: amount.toFixed(2),
        isDiscount: row.direction === 'DISCOUNT' || row.atCost,
      })),
      total: selection.total.toFixed(2),
      currency: 'TMT',
      // Scan the receipt QR to add this bill to your app account (cashback).
      // The order id is the same UUID that syncs to the cloud, so the cloud
      // /claim/<id> resolves it.
      //
      // An order placed from a guest's own account is already on that
      // account: the QR would only offer to claim what they have.
      qrUrl: order.appCustomerId ? undefined : `${menuBaseUrl()}/claim/${order.id}`,
      design: {
        slogan: branch.receiptSlogan,
        address: branch.receiptAddress,
        phone: branch.receiptPhone,
        footer: branch.receiptFooter,
        showQr: branch.receiptShowQr,
        // Checked by the DTO on the way in and stored as JSON; a row from
        // before the column existed is null, which the builder reads as
        // "print the stock bill".
        styles: jsonMap<ReceiptDesign['styles']>(branch.receiptStyles),
        placement: jsonMap<ReceiptDesign['placement']>(branch.receiptPlacement),
      },
    });

    if (target) {
      // The cafe's logo goes on the paper ahead of everything else, when the
      // cafe has given us one. Binary, so the text is encoded separately and
      // the two are handed to the socket as bytes.
      const logo = branch.receiptShowLogo
        ? await this.receiptLogo.command(paperWidth)
        : null;
      const paper = logo
        ? Buffer.concat([logo, encodeTicket(receipt, target.model)])
        : receipt;
      const result = await sendTicket(target.ip, target.port, paper, undefined, target.model);
      if (!result.success) {
        this.logger.warn(
          `Bill for order #${order.orderNumber} did not print${target.name ? ` on ${target.name}` : ''}: ${result.error}`,
        );
      }
    } else {
      this.logger.log(
        `Bill for order #${order.orderNumber} requested — no receipt printer configured`,
      );
    }

    // A copy of a settled bill is paper only: the request time, the figure
    // and the billed quantities were written when the order was open, and a
    // closed order has nobody on the floor waiting to hear it changed.
    if (copyOnly) return order;

    const updated = await this.prisma.$transaction(async (tx) => {
      // Remember what went on this paper, so asking for the rest afterwards
      // opens with the rest already ticked. Capped at the line: a reprint of
      // something already billed marks it billed, never more than it is.
      for (const { item, quantity } of selection.lines) {
        const billed = Math.min(item.quantity, item.billedQuantity + quantity);
        if (billed !== item.billedQuantity) {
          await tx.orderItem.update({
            where: { id: item.id },
            data: { billedQuantity: billed },
          });
        }
      }
      await this.journal.record(tx, ctx, {
        action: order.billRequestedAt ? 'order.bill_reprinted' : 'order.bill_printed',
        order: { id: order.id, orderNumber: order.orderNumber },
        amount: selection.total,
        details: { lines: selection.lines.length },
      });
      return tx.order.update({
        where: { id: order.id },
        data: {
          // Keep the first request's time: it is when the guest asked, and
          // reprinting does not change that.
          billRequestedAt: order.billRequestedAt ?? new Date(),
          // The figure does move on a reprint, though — the cashier may have
          // picked different dishes this time.
          billAmount: selection.total,
        },
        include: ORDER_INCLUDE,
      });
    });
    await this.notifyOrderChanged(updated, 'ORDER_UPDATED', updated);
    return updated;
  }

  /**
   * The food has left the pass: a waiter handed a dine-in order to the table,
   * or a cashier handed a takeaway across the counter.
   *
   * Until now the only thing that happened after READY was payment, so a
   * ready ticket sat on the pass until somebody took the money and the
   * kitchen's pickup column never emptied on purpose. Handing food over and
   * being paid for it are different events, minutes or an hour apart, and a
   * kitchen needs the first one.
   *
   * Nothing clears the pickup column by hand: it lists orders that are still
   * SENT_TO_KITCHEN, COOKING or READY, so this transition takes the ticket
   * off it by being what it is.
   */
  /// The order follows its lines.
  ///
  /// A waiter used to carry the last dish over, tick it off, and then press a
  /// second button to say the order itself had been served — which is the
  /// same fact twice, and the second half got forgotten. Once every line a
  /// waiter is responsible for has gone to the table, the order has been
  /// served; when a new dish turns up, it has not been served any more.
  ///
  /// A line nobody has accepted yet counts as not served. It is food the
  /// guest has asked for and not been given, which is the whole question
  /// this answers.
  private async syncServedFromItems(orderId: string) {
    const order = await this.prisma.order.findUniqueOrThrow({
      where: { id: orderId },
      include: { items: true },
    });

    // A delivery is handed over by the courier, and a paid bill says the
    // more important thing — neither takes its status from the floor.
    if (order.orderType === 'DELIVERY') return;
    const live = order.items.filter((i) => i.cancelledAt === null);
    if (live.length === 0) return;
    const allServed = live.every((i) => i.served);

    if (allServed) {
      if (order.orderStatus === 'SERVED') return;
      const paidFor = !HANDOVER_STATUSES.includes(order.orderStatus);
      if (paidFor) {
        // Takeaway pays at the counter while the food is still cooking, so
        // by the time the bag goes over the status is already CLOSED. The
        // handover is still worth recording — in servedAt only.
        if (order.orderStatus === 'CLOSED' && order.servedAt === null) {
          await this.prisma.order.update({
            where: { id: orderId },
            data: { servedAt: new Date() },
          });
        }
        return;
      }
      await this.prisma.order.update({
        where: { id: orderId },
        data: { servedAt: new Date(), orderStatus: 'SERVED' },
      });
      return;
    }

    // Something is back on the table's account, so the order has not been
    // handed over. The stamp is cleared on its own terms rather than only
    // when the status still says SERVED: the kitchen's roll-up may already
    // have moved the status for the new dish, and a servedAt left behind
    // would have the bill claim a handover that has been undone.
    if (order.servedAt === null && order.orderStatus !== 'SERVED') return;
    await this.prisma.order.update({
      where: { id: orderId },
      data: {
        servedAt: null,
        // Only when the status itself still says served; the kitchen's own
        // roll-up decides between READY, COOKING and SENT_TO_KITCHEN.
        ...(order.orderStatus === 'SERVED'
          ? { orderStatus: 'READY' as const }
          : {}),
      },
    });
    if (order.orderStatus === 'SERVED') {
      await this.kitchen.syncOrderStatusFromItems(orderId);
    }
  }

  async markServed(ctx: RequestContext, orderId: string) {
    const order = await this.findOwned(orderId, ctx.branchId);

    // Saying it twice is what two people with two devices do. The second one
    // is not an error, and the first time stands — that is when the guest
    // actually got their food.
    if (order.servedAt || order.orderStatus === 'SERVED') return order;

    if (order.orderType === 'DELIVERY') {
      httpFail(400, 'A delivery is handed over by the courier, not here');
    }
    // Takeaway gets paid at the counter while the food is still cooking, and
    // paying closes the order — so by the time the bag goes over the counter
    // the status is already CLOSED. The handover is still worth recording, but
    // only in servedAt: there is one status field, and a bill that is paid is
    // the more important thing for it to say.
    const alreadyPaidFor = order.orderStatus === 'CLOSED';
    if (!alreadyPaidFor) {
      this.requireStatus(order, HANDOVER_STATUSES, 'This order is not out for serving');
    }

    const served = await this.prisma.order.update({
      where: { id: order.id },
      data: {
        servedAt: new Date(),
        ...(alreadyPaidFor ? {} : { orderStatus: 'SERVED' as const }),
      },
      include: ORDER_INCLUDE,
    });
    await this.journal.recordAfter(ctx, {
      action: 'order.served',
      order: { id: served.id, orderNumber: served.orderNumber },
    });
    await this.notifyOrderChanged(served, 'ORDER_UPDATED', served);
    return served;
  }

  /// [internal] — the box cancelling on its own account (the guest's whole
  /// first order turned down before the kitchen saw it), not a person at the
  /// till: the window after the kitchen is not asked about.
  async cancelOrder(
    ctx: RequestContext,
    orderId: string,
    dto: CancelOrderDto,
    { internal = false }: { internal?: boolean } = {},
  ) {
    const order = await this.findOwned(orderId, ctx.branchId);
    if (!internal) await this.assertNoRunningGame(order.id);
    this.requireStatus(order, CANCELLABLE_STATUSES, 'Order can no longer be cancelled');
    // A delivery the courier has paid for is the courier's money in the
    // drawer. Cancelling it here would leave that money CAPTURED against an
    // order that no longer exists; the courier-returned route gives it back
    // and cancels in one go.
    if (order.orderType === 'DELIVERY' && money(order.amountPaid).gt(0)) {
      httpFail(
        400,
        'The courier has paid for this delivery — give the money back first ' +
          '(POST /orders/:id/courier-returned), which also cancels the order',
      );
    }
    if (!internal) await this.assertKitchenCancelWindow(ctx, order);

    const cancelled = await this.prisma.$transaction(async (tx) => {
      // Releasing the promotions this order held frees their global max_uses
      // budget — a cancelled order never consumed the promotion.
      await tx.orderPromotion.deleteMany({ where: { orderId: order.id } });
      // If this order had already taken stock off the shelves — it was closed
      // and is being cancelled after the fact — put it back. A second,
      // opposite movement, never an edit of the first (R10). An order that
      // never closed deducted nothing, and this finds nothing to undo.
      await this.stock.returnForOrder(tx, order.id);
      // И с кухни: иначе строки отменённого заказа навсегда остаются
      // «готовится» или «приготовлено» (stopItemsForCancelledOrder).
      await this.kitchen.stopItemsForCancelledOrder(order.id, tx);
      await this.journal.record(tx, ctx, {
        action: 'order.cancelled',
        order: { id: order.id, orderNumber: order.orderNumber },
        amount: order.total,
        details: { reason: dto.reason, ...(internal ? { by: 'system' } : {}) },
      });
      return tx.order.update({
        where: { id: order.id },
        data: {
          orderStatus: 'CANCELLED',
          cancelledReason: dto.reason,
          cancelledBy: ctx.userId,
          cancelledAt: new Date(),
        },
        include: ORDER_INCLUDE,
      });
    });
    await this.tables.releaseIfNoActiveOrders(order.tableId);
    await this.returnGuestShare(ctx, order);
    await this.printKitchenStop(order, dto.reason);
    await this.notifyOrderChanged(cancelled, 'ORDER_UPDATED', cancelled);
    return cancelled;
  }

  /// Отмена после кухни — в пределах окна филиала, дальше только с правом
  /// администратора.
  ///
  /// Окно считается от `sentAt`: с этой минуты повар держит бумагу и может
  /// начать. Гость, передумавший сразу, укладывается в окно; отмена давно
  /// приготовленного заказа — это уже списание еды, и решает его старший.
  /// Правом старшего взято `settings.manage` — оно есть у администратора
  /// филиала и владельца и нет у кассира; отдельного права «отмена после
  /// кухни» пока нет, и заводить его ради одного правила было бы рано.
  ///
  /// Доставка окна не держит. Там отмена — почти всегда «клиент не взял
  /// трубку» или «отказался у двери», и выясняется это через час после
  /// кухни. Деньги курьера и курьер в пути охраняются отдельно (выше и в
  /// CANCELLABLE_STATUSES).
  private async assertKitchenCancelWindow(
    ctx: RequestContext,
    order: { sentAt: Date | null; orderType: string; branchId: string },
  ): Promise<void> {
    if (!order.sentAt) return;
    if (order.orderType === 'DELIVERY') return;
    const branch = await this.prisma.branch.findUnique({
      where: { id: order.branchId },
      select: { kitchenCancelMinutes: true },
    });
    const minutes = branch?.kitchenCancelMinutes ?? DEFAULT_KITCHEN_CANCEL_MINUTES;
    if (Date.now() - order.sentAt.getTime() <= minutes * 60_000) return;
    if (await hasPermission(this.prisma, ctx, 'settings.manage')) return;
    httpFail(
      403,
      minutes > 0
        ? `Заказ на кухне дольше ${minutes} мин — отменить его может только администратор филиала`
        : 'Заказ уже на кухне — отменить его может только администратор филиала',
    );
  }

  /// Стоп-тикет кухне на отменённый заказ.
  ///
  /// Только то, что кухня получила и ещё не отдала: строки, принятые на
  /// заказе, который ушёл на кухню, и не вынесенные. Строка, снятая раньше,
  /// и строка, на которую официант уже попросил отмену, свой стоп-тикет
  /// получили — второй раз им не печатается. Без гарантии, как всякая печать:
  /// выключенный принтер не мешает отменить заказ.
  private async printKitchenStop(
    order: Awaited<ReturnType<OrdersService['findOwned']>>,
    reason: string,
  ): Promise<void> {
    if (!order.sentAt || order.servedAt) return;
    const lines = order.items.filter(
      (item) =>
        item.lockedAt !== null &&
        item.cancelledAt === null &&
        item.cancelRequestedAt === null &&
        item.kitchenStatus !== 'CANCELLED',
    );
    if (lines.length === 0) return;
    try {
      await this.kitchen.printOrderCancelTickets(order, lines, reason);
    } catch (err) {
      this.logger.error(
        `Stop ticket for cancelled order #${order.orderNumber} failed: ${(err as Error).message}`,
      );
    }
  }

  /// When a member of staff adds an item, whether it counts as already
  /// accepted.
  ///
  /// On an order the kitchen already has, yes — the person adding it is the
  /// person who would otherwise confirm it. On an order still waiting to be
  /// accepted, no: acceptOrder stamps every item in one go, and stamping
  /// early would leave the waiter's own additions locked for editing before
  /// they had accepted anything.
  private staffAcceptanceStamp(order: { orderStatus: string }): Date | null {
    return order.orderStatus === 'PENDING' ? null : new Date();
  }

  async acceptOrder(ctx: RequestContext, orderId: string) {
    const order = await this.findOwned(orderId, ctx.branchId);
    this.requireStatus(order, ['PENDING'], 'Only a PENDING order can be accepted');
    if (!order.tableId && order.fromTableId) {
      await this.assertWaiterMayTakeFromTable(ctx, order.fromTableId);
    } else {
      await this.assertWaiterAssignedToOrderTable(ctx, order.tableId);
    }

    // Stamp what the guest ordered in the same transaction that accepts it,
    // so there is no window where the order is accepted but its items are
    // still editable.
    let accepted;
    try {
      accepted = await this.prisma.$transaction(async (tx) => {
        // Принять заказ можно один раз (Расул, 13 Dec 2026: два официанта
        // открыли один непринятый заказ, второй нажал «принять» после
        // первого). Статус проверяется и меняется одним UPDATE: второй
        // запрос ждёт строку, а дождавшись, видит уже не PENDING.
        const claimed = await tx.order.updateMany({
          where: { id: order.id, orderStatus: 'PENDING' },
          data: { orderStatus: 'OPEN', servedBy: ctx.userId },
        });
        if (claimed.count === 0) {
          httpFail(409, 'This order has already been accepted');
        }
        await tx.orderItem.updateMany({
          // Снятая строка не принимается вместе с остальными. Раньше условие
          // было одно — «не принято», — и снятого «не принятого» не бывало.
          // Теперь бывает: официант убрал одно блюдо из двух и отправил
          // второе, и без этой оговорки на кухню уехали бы оба.
          where: { orderId: order.id, lockedAt: null, cancelledAt: null },
          data: { lockedAt: new Date() },
        });
        await this.journal.record(tx, ctx, {
          action: 'order.accepted',
          order: { id: order.id, orderNumber: order.orderNumber },
        });
        return tx.order.findUniqueOrThrow({
          where: { id: order.id },
          include: ORDER_INCLUDE,
        });
      });
    } catch (err) {
      // A table holds one active order (orders_one_active_per_table), and a
      // PENDING one does not count — so the clash only appears here, at the
      // moment this order stops being PENDING.
      //
      // It used to escape as a 500. The waiter, standing at the table, was
      // told "internal server error" for an ordinary situation: somebody
      // else's order is still open on that table. Say which one, so they can
      // go and close it instead of pressing the button again.
      // Prisma names the index when it knows it and the columns when it does
      // not. `orders_one_active_per_table` is a partial index put there by a
      // raw migration, so it arrives as `table_id` — accept both rather than
      // let the 500 back through if that ever changes.
      const clashed =
        isUniqueViolation(err, 'orders_one_active_per_table') ||
        isUniqueViolation(err, 'table_id');
      if (clashed && order.tableId) {
        const active = await this.findActiveOrderForTable(order.tableId);
        httpFail(
          409,
          active
            ? `Order #${active.orderNumber} is still open on this table — close it first`
            : 'Another order is already open on this table — close it first',
        );
      }
      throw err;
    }
    // Accepting is what makes a guest's order the kitchen's business.
    this.autoPrint.schedule(accepted.id);
    const [decorated] = await withAuthorNames(this.prisma, await withItemStatuses(this.prisma, [accepted]));
    await this.notifyOrderChanged(decorated, 'ORDER_UPDATED', decorated);
    return decorated;
  }

  /// Accepts the items a guest added to an order that was already accepted.
  ///
  /// The order's own status is left alone on purpose: the first half of the
  /// ticket really is with the kitchen, and pushing the whole order back to
  /// PENDING would say otherwise. Only the new lines change hands.
  async acceptPendingItems(ctx: RequestContext, orderId: string) {
    const order = await this.findOwned(orderId, ctx.branchId);
    this.requireStatus(
      order,
      APPENDABLE_STATUSES,
      'Order is closed — nothing left to accept',
    );
    await this.assertWaiterAssignedToOrderTable(ctx, order.tableId);

    // Снятое официантом сюда не попадает: «не принято» и «ждёт принятия» —
    // это с некоторых пор разные вещи.
    const waiting = order.items.filter(
      (item) => item.lockedAt === null && item.cancelledAt === null,
    );
    if (waiting.length === 0) {
      httpFail(400, 'This order has no items waiting to be accepted');
    }

    // Только ещё не принятые: если другой официант успел принять эти строки
    // между чтением заказа и этой записью, второй приём ничего не трогает и
    // так и говорит (13 Dec 2026, два официанта на одном заказе).
    const taken = await this.prisma.orderItem.updateMany({
      where: {
        id: { in: waiting.map((item) => item.id) },
        lockedAt: null,
        cancelledAt: null,
      },
      data: { lockedAt: new Date() },
    });
    if (taken.count === 0) {
      httpFail(409, 'These items have already been accepted');
    }

    const updated = await this.findOwned(orderId, ctx.branchId);
    // Now, and only now, the kitchen may have them.
    this.autoPrint.schedule(orderId);
    // A dish added to an order the kitchen had already finished takes it
    // out of READY — the floor was being told the food was up while a new
    // dish sat unmade.
    await this.kitchen.syncOrderStatusFromItems(orderId);
    await this.journal.recordAfter(ctx, {
      action: 'order.pending_accepted',
      order: { id: updated.id, orderNumber: updated.orderNumber },
      details: { items: briefItems(waiting) },
    });
    await this.notifyOrderChanged(updated, 'ORDER_UPDATED', updated);
    return updated;
  }

  /// Перенести непринятые блюда в другой счёт того же стола.
  ///
  /// Расул, 17 дек 2026: «когда на один столик открыто несколько заказов, и с
  /// меню приходит новый заказ, официант мог выбирать, в какой именно заказ
  /// добавить блюдо».
  ///
  /// Планшет кладёт заказ гостя на основной счёт стола ([createPublicOrder]):
  /// гость, ткнувший в меню, про счета ничего не говорил, а выбирать за него
  /// некому. У стола, который попросил считать врозь, счетов несколько, и
  /// угадывать нельзя — поэтому выбор остаётся официанту, у стола.
  ///
  /// Переносятся только строки, которые никто ещё не принял: принятое уже на
  /// кухне и в счёте, и двигать его — это разделение счёта ([splitOrder]), а
  /// не приём заказа. Приёма здесь тоже нет: блюда ложатся в выбранный счёт
  /// такими же ожидающими, и официант отправляет их на кухню той же кнопкой,
  /// что и всегда. Так остаётся дорога назад — гость передумал, и строка
  /// снимается, где бы она ни лежала.
  async movePendingItems(ctx: RequestContext, orderId: string, dto: MoveItemsDto) {
    if (dto.targetOrderId === orderId) {
      httpFail(400, 'That is the same order');
    }
    const order = await this.findOwned(orderId, ctx.branchId);
    this.requireStatus(order, APPENDABLE_STATUSES, 'Order is closed — nothing left to move');
    await this.assertWaiterAssignedToOrderTable(ctx, order.tableId);

    const target = await this.findOwned(dto.targetOrderId, ctx.branchId);
    this.requireStatus(target, APPENDABLE_STATUSES, 'That bill is closed');
    // Только в пределах стола. Счёт соседнего стола — это переезд заказа
    // ([moveToTable]), и он спрашивает про бронь, занятость и время; здесь
    // же речь о том, как компания за одним столом делит свой счёт.
    if (!order.tableId || order.tableId !== target.tableId) {
      httpFail(400, 'Both bills must belong to the same table');
    }

    const waiting = order.items.filter(
      (item) => item.lockedAt === null && item.cancelledAt === null,
    );
    if (waiting.length === 0) {
      httpFail(400, 'This order has no items waiting to be accepted');
    }
    // Названный, но не ожидающий id — это отказ, а не тихий пропуск: иначе
    // официант уйдёт от стола уверенным, что блюдо он перенёс.
    const chosen = dto.itemIds
      ? dto.itemIds.map((id) => {
          const item = waiting.find((row) => row.id === id);
          if (!item) httpFail(400, 'That dish is not waiting to be accepted on this order');
          return item!;
        })
      : waiting;

    await this.prisma.$transaction(async (tx) => {
      // Ещё не принятые — на случай, если второй официант принял их, пока
      // первый выбирал счёт. Тогда переносить нечего, и так и скажем.
      const moved = await tx.orderItem.updateMany({
        where: {
          id: { in: chosen.map((item) => item.id) },
          orderId: order.id,
          lockedAt: null,
          cancelledAt: null,
        },
        data: { orderId: target.id },
      });
      if (moved.count === 0) {
        httpFail(409, 'These items have already been accepted');
      }
      await this.recomputeTotalsIn(tx, order.id);
      await this.recomputeTotalsIn(tx, target.id);
    });

    const [from, to] = await Promise.all([
      this.findOwned(order.id, ctx.branchId),
      this.findOwned(target.id, ctx.branchId),
    ]);
    await this.journal.recordAfter(ctx, {
      action: 'order.pending_moved',
      order: { id: from.id, orderNumber: from.orderNumber },
      details: { to: to.orderNumber, items: briefItems(chosen) },
    });
    await this.notifyOrderChanged(from, 'ORDER_UPDATED', from);
    await this.notifyOrderChanged(to, 'ORDER_UPDATED', to);
    return to;
  }

  /// Отклонить то, что гость заказал, а официант не принял.
  ///
  /// Зеркало [acceptPendingItems], и стоит рядом с ней на экране: подойдя к
  /// столу, официант либо отправляет заказ на кухню, либо снимает его —
  /// гость ткнул не туда, передумал, заказал второй раз то же самое. До сих
  /// пор второго выхода не было вовсе: принять или оставить висеть.
  ///
  /// Кассир здесь не нужен, и это не послабление. Непринятая строка не
  /// печаталась, кухня её не видела, продуктов на неё не потратили, и в счёт
  /// она попадёт только после принятия. Снять её — часть приёма заказа, а не
  /// списание денег; поэтому право то же, что на «отправить» (`orders.create`),
  /// и официант ограничен своими столами так же, как там.
  ///
  /// Строки помечаются отменёнными, а не удаляются: заказ — это ещё и то, что
  /// на столе происходило, и «гость заказал и передумал» стоит того, чтобы
  /// остаться в истории. На счёт они не попадают — [isBillable] их не считает.
  async rejectPendingItems(
    ctx: RequestContext,
    orderId: string,
    dto: RejectItemsDto = {},
  ) {
    const order = await this.findOwned(orderId, ctx.branchId);
    this.requireStatus(
      order,
      APPENDABLE_STATUSES,
      'Order is closed — nothing left to turn down',
    );
    await this.assertWaiterAssignedToOrderTable(ctx, order.tableId);

    const waiting = order.items.filter(
      (item) => item.lockedAt === null && item.cancelledAt === null,
    );
    if (waiting.length === 0) {
      httpFail(400, 'This order has no items waiting to be accepted');
    }

    // Названные строки, если их назвали. Гость, попросивший убрать одно блюдо
    // из двух, не должен лишиться второго.
    const chosen = dto.itemIds
      ? waiting.filter((item) => dto.itemIds!.includes(item.id))
      : waiting;
    if (dto.itemIds && chosen.length !== dto.itemIds.length) {
      httpFail(400, 'Some of those items are not waiting to be accepted');
    }

    await this.prisma.orderItem.updateMany({
      where: { id: { in: chosen.map((item) => item.id) } },
      data: {
        cancelledAt: new Date(),
        cancelledBy: ctx.userId,
        cancelReason: 'GUEST_CHANGED_MIND',
        // Снято до кухни — платить не за что.
        chargeGuest: false,
      },
    });
    await this.recomputeTotals(orderId);

    await this.journal.recordAfter(ctx, {
      action: 'order.pending_rejected',
      order: { id: order.id, orderNumber: order.orderNumber },
      details: { items: briefItems(chosen) },
    });
    const updated = await this.findOwned(orderId, ctx.branchId);
    // Первый заказ гостя, снятый целиком, не должен оставаться пустой
    // строчкой на столе: платить не за что, кухне нечего готовить, стол
    // свободен. Дозаказ сюда не попадает — на заказе остаётся то, что
    // кухня уже готовит.
    if (!updated.items.some(isBillable)) {
      return this.cancelOrder(
        ctx,
        orderId,
        { reason: 'Гость отменил заказ до отправки на кухню' },
        { internal: true },
      );
    }

    await this.notifyOrderChanged(updated, 'ORDER_UPDATED', updated);
    return updated;
  }

  // ---------------------------------------------------------------------
  // Public (tablet) order creation — no caller identity. branchId and
  // tenantId are derived from tableId's own hall, never accepted from the
  // client, same rule as public-tables.controller.ts's call-waiter route.
  // Lands as PENDING with createdBy left null (see schema comment) until a
  // waiter in the authenticated app calls acceptOrder above.
  // ---------------------------------------------------------------------

  async createPublicOrder(dto: PublicCreateOrderDto) {
    const tapped = await this.prisma.diningTable.findUnique({
      where: { id: dto.tableId },
      include: { hall: true },
    });
    if (!tapped) throw new NotFoundException('Table not found');
    // The tablet on a table joined into a banquet orders onto the banquet's
    // bill — the guest sitting there is at the same party.
    const table = tapped.parentTableId
      ? await this.prisma.diningTable.findUniqueOrThrow({
          where: { id: tapped.parentTableId },
          include: { hall: true },
        })
      : tapped;
    const branchId = table.hall.branchId;
    // Планшет на бильярдном столе (если он там вообще стоит) заказывает в
    // пустоту: еда идёт на обычный стол, а не в счёт игры.
    await this.assertTableTakesFood(table.id);
    const branch = await this.prisma.branch.findUniqueOrThrow({ where: { id: branchId } });

    // The guest path is where the branch's own switches apply. The till is
    // not gated by them — a cashier takes a phone order whatever the tablets
    // are doing — but a tablet in a guest's hands is the cafe speaking, and
    // a kitchen that has stopped taking orders has to be able to say so.
    const paused = pausedUntil(branch);
    if (paused) {
      httpFail(400, 'The kitchen has paused new orders — flag down a staff member');
    }
    if (!branch.dineInEnabled) {
      httpFail(400, 'This branch is not taking orders from the table right now');
    }

    const shift = await this.prisma.shift.findFirst({ where: { branchId, status: 'OPEN' } });
    if (!shift) {
      httpFail(400, 'This branch has no open shift right now — flag down a staff member');
    }

    // Заказ «с собой» и доставка за стол не садятся: гость у стойки ждёт
    // пакет, а не занимает место в зале. Стол нужен только чтобы найти
    // филиал, и дальше о нём речи нет — ни в заказе, ни в его занятости,
    // ни в правиле «один активный заказ на стол».
    const orderType = dto.orderType ?? 'DINE_IN';
    const atTable = orderType === 'DINE_IN';
    // То же правило, что и на кассе: доставка без адреса — это не заказ, а
    // загадка для курьера.
    if (orderType === 'DELIVERY' && !dto.deliveryAddress?.trim()) {
      httpFail(400, 'deliveryAddress is required for a DELIVERY order');
    }

    // One active order per table: add the guest's items to the table's live
    // order if it already has one, otherwise open a fresh PENDING order.
    // Только для заказа в зале: пакет с собой не должен дописываться в чужой
    // счёт за столом, с которого его заказали.
    const existing = atTable ? await this.findActiveOrderForTable(table.id) : null;
    let orderId: string;
    const isNew = existing === null;
    if (existing) {
      orderId = existing.id;
    } else {
      try {
        const order = await this.insertNewOrder(shift!, {
          tenantId: branch.tenantId,
          branchId,
          tableId: atTable ? table.id : null,
          orderType,
          orderStatus: 'PENDING',
          customerName: dto.customerName,
          customerPhone: dto.customerPhone,
          deliveryAddress:
            orderType === 'DELIVERY' ? dto.deliveryAddress!.trim() : null,
          // «Со стола 4» — заказ с собой или доставку пробили с планшета за
          // столом, и касса с официантом должны видеть, откуда он (Расул,
          // 11 Dec 2026). В заметке: её показывают все приложения, и полей в
          // синхронизируемой таблице для этого не нужно.
          note: atTable ? dto.note : fromTableNote(tapped.name, dto.note),
          // Стол, с которого пробили: по нему официант находит заказ.
          fromTableId: atTable ? null : tapped.id,
          createdBy: null,
        });
        orderId = order.id;
      } catch (err) {
        if (isUniqueViolation(err, 'orders_shift_order_number')) throw err;

        // Race with another submission for this table — fall back to whichever
        // order won the single-active-order slot and add the items to it.
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
          // Гонка за единственный активный заказ стола бывает только у
          // заказа в зале: у «с собой» этого слота нет.
          const active = atTable ? await this.findActiveOrderForTable(table.id) : null;
          if (!active) throw err;
          orderId = active.id;
        } else {
          throw err;
        }
      }
    }

    // Комментарий второй и последующих отправок.
    //
    // Он просто пропадал: заметка писалась только при создании заказа, а
    // гость, дозаказавший блюдо и написавший «без лука», получал её в
    // никуда. Официант читал карточку и не видел того, что гость написал.
    //
    // Дописывается, а не затирает: первая заметка относилась к первым
    // блюдам и остаётся верной. Повтор того же текста не дублируется —
    // гость, отправивший ту же мысль дважды, имел в виду её один раз.
    const freshNote = dto.note?.trim();
    if (!isNew && freshNote) {
      const current = (existing?.note ?? '').trim();
      if (!current.includes(freshNote)) {
        const joined = current ? `${current}\n${freshNote}` : freshNote;
        await this.prisma.order.update({
          where: { id: orderId },
          data: { note: joined.slice(0, MAX_NOTE_LENGTH) },
        });
      }
    }

    const round = await this.nextRound(orderId);
    const sort = await this.nextSort(orderId);
    for (const [index, item] of dto.items.entries()) {
      const quantity = item.quantity ?? 1;
      if (item.itemType === 'DISH') {
        await this.addDishItem(branchId, orderId, item, quantity, null, round, sort + index);
      } else {
        await this.addComboItem(branchId, orderId, item, quantity, null, round, sort + index);
      }
    }

    await this.attachAutoServices({
      id: orderId,
      branchId,
      orderType,
      tableId: atTable ? table.id : null,
    });
    await this.recomputeTotals(orderId);
    const created = await this.findOwned(orderId, branchId);
    if (atTable) await this.tables.markOccupied(table.id);

    // Not for the guest's own items — those wait for a waiter to accept them.
    // This is here for the case where the order already had accepted items
    // whose ticket had not gone out yet; flush() picks only accepted lines.
    this.autoPrint.schedule(orderId);

    // Its own type, not ORDER_UPDATED: that one also fires on the waiter's own
    // edits, so reusing it would light up their table every time they added a
    // dish themselves. This says specifically "the guest ordered more".
    await this.journal.recordAfter(null, {
      action: isNew ? 'order.created' : 'order.items_added',
      order: { id: created.id, orderNumber: created.orderNumber },
      details: { round, items: briefItems(created.items.filter((i) => i.roundNumber === round)) },
      branchId,
      device: 'guest',
    });
    await this.notifyOrderChanged(
      atTable ? created : { ...created, fromTableId: tapped.id },
      isNew ? 'NEW_ORDER_PENDING' : 'GUEST_ITEMS_ADDED',
      // fromTable — новое поле: старые приложения его не читают, новые
      // пишут «Стол 4 · Новый заказ».
      atTable ? created : { ...created, fromTable: { id: tapped.id, name: tapped.name } },
    );

    return created;
  }

  /// Районы службы для выбора при доставке; пусто — служба не подключена.
  deliveryRegions(ctx: RequestContext) {
    return branchRegions(this.prisma, ctx.branchId);
  }

  /// The one place a row is added to `orders`, for every channel on this box.
  ///
  /// The licence is checked here and not at the top of the two callers, because
  /// both of them may turn out to be adding to an order that is already open,
  /// and that must keep working whatever the licence says. An order arriving
  /// from the cloud does not come through here at all: sync applies it as a row
  /// and nothing may stand in its way. one-way-in.spec.ts fails if anything
  /// else starts creating orders.
  private async insertNewOrder(
    shift: { id: string; openedAt: Date },
    data: Omit<Prisma.OrderUncheckedCreateInput, 'shiftId' | 'orderNumber'>,
  ) {
    this.licence.assertNewOrdersOpen(shift);
    return this.prisma.$transaction(async (tx) => {
      const orderNumber = await this.nextOrderNumber(tx, shift.id);
      // Кому идёт доставка этого заказа (12 дек 2026): что прислал клиент,
      // иначе снимок настройки филиала — её смена потом заказ не трогает.
      // Не доставка — NULL.
      const deliveryFeeToCafe =
        data.orderType === 'DELIVERY'
          ? (data.deliveryFeeToCafe ?? (await branchTakesDeliveryFee(tx, data.branchId)))
          : null;
      return tx.order.create({
        data: { ...data, deliveryFeeToCafe, shiftId: shift.id, orderNumber },
        include: ORDER_INCLUDE,
      });
    });
  }

  // ---------------------------------------------------------------------
  // Item builders
  // ---------------------------------------------------------------------

  /// The round a new submission belongs to.
  ///
  /// One past whatever is already on the order, so everything sent together
  /// shares a number and a later trip to the table gets its own.
  private async nextRound(
    orderId: string,
    db: Prisma.TransactionClient | PrismaService = this.prisma,
  ): Promise<number> {
    const highest = await db.orderItem.aggregate({
      where: { orderId },
      _max: { roundNumber: true },
    });
    return (highest._max.roundNumber ?? 0) + 1;
  }

  /// Where the next submission's first line sits on the order.
  ///
  /// Lines are shown in this order, and rows in a table have no order of
  /// their own — without a number of its own a follow-up dish can come back
  /// above the one it followed.
  private async nextSort(orderId: string): Promise<number> {
    return this.prisma.orderItem.count({ where: { orderId } });
  }

  /// What to charge this order for the table, and which booking for.
  ///
  /// Once per booking: a party that settles up and orders again under the
  /// same booking is not charged twice, and neither is the second round that
  /// opens its own order after the first was closed.
  private async bookingCharge(
    branchId: string,
    tableId: string | null | undefined,
  ): Promise<{
    reservationId: string;
    bookingFee: Prisma.Decimal;
    services: ServiceCharge[];
  } | null> {
    if (!tableId) return null;
    const [branch, services] = await Promise.all([
      this.prisma.branch.findUnique({
        where: { id: branchId },
        select: { bookingFee: true },
      }),
      // Плата за бронь услугой (17 дек 2026): филиал заводит её в том же
      // справочнике, что и обслуживание, и тогда цена может отличаться по
      // залам, а часть её — уходить персоналу.
      this.prisma.serviceCharge.findMany({
        where: { branchId, onBooking: true, isActive: true, deletedAt: null },
        orderBy: { sortOrder: 'asc' },
      }),
    ]);

    // Услугой или старой колонкой, но никогда обоими сразу: иначе гость
    // платит за один и тот же придержанный стол дважды. Колонка остаётся
    // ради боксов, которые ещё не обновились, и ради прежних заказов.
    const fee = services.length > 0 ? ZERO : money(branch?.bookingFee ?? 0);
    if (fee.lte(0) && services.length === 0) return null;

    const booking = await this.tables.bookingCovering(tableId);
    if (!booking) return null;

    const alreadyCharged = await this.prisma.order.findFirst({
      where: {
        reservationId: booking.id,
        orderStatus: { not: 'CANCELLED' },
      },
      select: { id: true },
    });
    if (alreadyCharged) return null;

    return { reservationId: booking.id, bookingFee: fee, services };
  }

  /// Поставить на заказ услуги «за бронь» — те, что берут за придержанный
  /// стол (17 дек 2026).
  ///
  /// Отдельно от автоуслуг: те встают за то, что гость сидит за этим столом,
  /// и приходят на каждый заказ, а эта — один раз на бронь. Решение, брать
  /// ли её вообще, принимает `bookingCharge`; сюда приходит уже только то,
  /// что надо поставить.
  private async attachBookingServices(
    orderId: string,
    services: ServiceCharge[],
    db: Prisma.TransactionClient | PrismaService = this.prisma,
  ): Promise<void> {
    for (const service of services) {
      await db.orderServiceCharge.create({
        data: {
          orderId,
          serviceChargeId: service.id,
          nameSnapshot: service.name,
          nameRuSnapshot: service.nameRu,
          nameTmSnapshot: service.nameTm,
          nameTrSnapshot: service.nameTr,
          direction: service.direction,
          chargeType: service.chargeType,
          amount: service.amount,
          atCost: false,
          staffSharePercent: service.staffSharePercent,
        },
      });
    }
  }

  /// Change what this order is charged for its table, or take the charge off.
  ///
  /// The fee lands automatically on an order opened at a booked table, which
  /// is right nearly always and wrong sometimes: the booking was the cafe's
  /// own, the guest was moved, the manager waived it. Someone has to be able
  /// to say so without cancelling the order.
  async setBookingFee(
    ctx: RequestContext,
    orderId: string,
    dto: SetBookingFeeDto,
  ) {
    const order = await this.findOwned(orderId, ctx.branchId);
    if (['CLOSED', 'CANCELLED'].includes(order.orderStatus)) {
      httpFail(400, 'This order is already closed');
    }

    await this.prisma.order.update({
      where: { id: order.id },
      data: { bookingFee: dto.bookingFee },
    });
    await this.recomputeTotals(order.id);

    const updated = await this.findOwned(order.id, ctx.branchId);
    await this.notifyOrderChanged(updated, 'ORDER_UPDATED', updated);
    return updated;
  }

  /// What the guests at this table have ordered so far, for the tablet in
  /// front of them.
  ///
  /// No login, so it is deliberately a narrow view: the dishes with their
  /// quantities and what the kitchen has done with each, the money, and the
  /// order number. Not who took it, not who is cooking it, not the internal
  /// ids of anything a guest could then ask about. A tablet sitting on a
  /// table can be picked up by anyone in the room.
  ///
  /// A table joined into a banquet answers with the banquet's order: that is
  /// the bill the people sitting there are running.
  async getPublicOrderForTable(tableId: string, lang: string) {
    const tapped = await this.prisma.diningTable.findUnique({
      where: { id: tableId },
    });
    if (!tapped) throw new NotFoundException('Table not found');

    const order = await this.activeOrderRowForTable(
      tapped.parentTableId ?? tapped.id,
    );
    if (!order) return { order: null };

    const named = (row: { nameSnapshot: string; nameRuSnapshot: string | null; nameTmSnapshot: string | null }) =>
      (lang === 'ru' ? row.nameRuSnapshot : lang === 'tm' ? row.nameTmSnapshot : null) ??
      row.nameSnapshot;

    return {
      order: {
        orderNumber: order.orderNumber,
        publicNumber: order.publicNumber,
        status: order.orderStatus,
        // The guest asked for the bill and is waiting for it; the tablet can
        // stop offering to add more.
        billRequested: order.billRequestedAt !== null,
        createdAt: order.createdAt,
        items: order.items
          .filter((i) => i.cancelledAt === null)
          .map((i) => ({
            name: named(i),
            quantity: i.quantity,
            unitPrice: i.unitPrice.toFixed(2),
            totalPrice: i.totalPrice.toFixed(2),
            // What the kitchen has done with it, which is the question a
            // guest actually has while waiting.
            // The same derivation every other order response carries.
            status: orderItemStatus(i),
            extras: i.extras.map((e) => named(e)),
            // The picture as it was when the line was taken, so the guest's
            // own order reads like the menu they ordered it from. Already
            // built from the joined row, which never leaves this method.
            imageUrl: imageUrl(i.image ?? null),
            // Which trip to the kitchen this dish belongs to. A table orders
            // three times over an evening, and the guest reads their order
            // the way it happened rather than as one flat list.
            roundNumber: i.roundNumber,
          })),
        subtotal: order.subtotal.toFixed(2),
        discountTotal: order.discountTotal.toFixed(2),
        promotions: order.orderPromotions.map((p) => ({
          name: p.nameSnapshot,
          amount: p.discountAmount.toFixed(2),
        })),
        serviceCharge: order.taxTotal.toFixed(2),
        bookingFee: order.bookingFee.toFixed(2),
        deliveryFee: order.deliveryFee.toFixed(2),
        total: order.total.toFixed(2),
        currency: 'TMT',
      },
    };
  }

  /// The same price a guest tablet would be charged, before it sends.
  ///
  /// The tablet has no login, so it cannot use the till's quote — and it
  /// needs one more than the till does: it adds up its own basket in front
  /// of the guest, and it cannot work out a buy-two-get-one at all, so the
  /// figure on screen was simply wrong whenever one applied.
  ///
  /// The branch comes from the table, exactly as a public order's does. A
  /// table joined into a banquet is priced as the banquet, because that is
  /// the bill the guest's dishes land on.
  async quotePublic(dto: PublicQuoteDto) {
    const tapped = await this.prisma.diningTable.findUnique({
      where: { id: dto.tableId },
      include: { hall: true },
    });
    if (!tapped) throw new NotFoundException('Table not found');
    const table = tapped.parentTableId
      ? await this.prisma.diningTable.findUniqueOrThrow({
          where: { id: tapped.parentTableId },
          include: { hall: true },
        })
      : tapped;

    return this.quote(
      {
        userId: '',
        tenantId: '',
        branchId: table.hall.branchId,
        roleId: '',
      },
      { items: dto.items, orderType: 'DINE_IN', tableId: table.id },
    );
  }

  /// What a basket would cost if it were sent now.
  ///
  /// The till used to answer this itself by adding its lines up, which meant
  /// it could not know about a promotion at all: the basket read 28 for a
  /// drink the menu card had just shown at 22.40, and the discount only
  /// appeared once the order came back from the server. Everything here is
  /// the same code that prices a real order — the same line pricing, the same
  /// engine, the same arithmetic — so the figure the cashier reads out is the
  /// figure the guest is charged.
  ///
  /// Writes nothing. An order that does not exist cannot hold a promotion's
  /// global use, so a promotion down to its last use quotes as applying; the
  /// order is what claims it, and whoever sends first gets it.
  async quote(ctx: RequestContext, dto: QuoteOrderDto) {
    // Priced lines only. The categories each one belongs to are looked up by
    // the evaluation below, which is the same lookup a real order gets.
    const lines: BillableLine[] = [];
    for (const [index, item] of dto.items.entries()) {
      const quantity = item.quantity ?? 1;
      if (item.itemType === 'DISH') {
        const { dish, unitPrice } = await this.priceDishLine(ctx.branchId, item);
        lines.push({
          // The basket has no order items to name, so a line is identified by
          // where it sits. Nothing outside this call sees these.
          id: `line-${index}`,
          itemType: 'DISH',
          dishId: dish.id,
          comboId: null,
          unitPrice,
          quantity,
        });
      } else {
        if (!item.comboId) httpFail(400, 'comboId is required for a COMBO item');
        const { unitPrice } = await this.buildComboSlots(
          ctx.branchId,
          item.comboId!,
          item.comboSlotSelections ?? [],
        );
        lines.push({
          id: `line-${index}`,
          itemType: 'COMBO',
          dishId: null,
          comboId: item.comboId!,
          unitPrice,
          quantity,
        });
      }
    }

    const subtotal = round2(sumMoney(lines.map((l) => round2(l.unitPrice.mul(l.quantity)))));
    const branch = await this.prisma.branch.findUniqueOrThrow({
      where: { id: ctx.branchId },
      select: {
        maxOrderDiscountPercent: true,
        deliveryFee: true,
        freeDeliveryFrom: true,
        deliveryRegions: true,
      },
    });

    const { applied, nearly } = await this.evaluatePromotions(this.prisma, {
      // No order of its own yet, so every recorded use counts against the
      // max-uses gate — which is the honest reading before one exists.
      orderId: NO_ORDER,
      branchId: ctx.branchId,
      billable: lines,
      subtotal,
      includeNearly: true,
    });

    const booking =
      dto.orderType === 'DINE_IN'
        ? await this.bookingCharge(ctx.branchId, dto.tableId)
        : null;

    // A quote with no type named is a dine-in basket: that is what the till
    // sends when the cashier has not said otherwise.
    //
    // Обслуживание больше не отдельное число филиала, а автоуслуга из
    // справочника, поэтому и в котировке оно приходит теми же строками,
    // что и VIP-комната.
    const taxPercent = 0;
    const autoServices = await this.autoServicesFor(
      ctx.branchId,
      dto.orderType ?? 'DINE_IN',
      dto.tableId,
    );
    const pricing = priceOrder({
      subtotal,
      applied,
      maxOrderDiscountPercent: branch.maxOrderDiscountPercent,
      taxPercent,
      services: autoServices,
      // The same figure the order will be charged, worked out the same way:
      // a quote that names a different delivery price than the bill is worse
      // than no quote at all. Цену, поставленную руками, порог бесплатной
      // доставки не трогает — ни здесь, ни в пересчёте.
      deliveryFee:
        dto.orderType === 'DELIVERY'
          ? (parseRegions(branch.deliveryRegions).find((r) => r.id === dto.deliveryRegionId)?.fee ??
            dto.deliveryFee ??
            deliveryFeeFor(branch, Number(subtotal)))
          : 0,
      bookingFee: booking?.bookingFee ?? 0,
    });

    return {
      subtotal: pricing.subtotal.toFixed(2),
      discountTotal: pricing.discountTotal.toFixed(2),
      // Named, so the till can say what the money came off for instead of
      // printing an anonymous "Скидка" the cashier cannot explain.
      promotions: applied.map((a) => ({
        promotionId: a.promotionId,
        nameSnapshot: a.nameSnapshot,
        // All three, because the reader picks: this answer goes to a till, a
        // guest tablet and a printer, and they are not all in one language.
        nameRuSnapshot: a.nameRuSnapshot,
        nameTmSnapshot: a.nameTmSnapshot,
        discountAmount: a.discountAmount.toFixed(2),
        // Held at its limit: the line prices no longer add up to this
        // figure, so a screen showing both must stop striking them through.
        capped: a.capped,
      })),
      // Обслуживание теперь приходит автоуслугами, а не процентом филиала.
      // Поле осталось прежним, чтобы касса, собранная до этой правки, не
      // потеряла строку «Обслуживание»: в ней та же сумма, просто считанная
      // из справочника.
      serviceCharge: pricing.serviceCharges.toFixed(2),
      serviceChargePercent: taxPercent,
      // Поимённо: планшет и касса показывают гостю, из чего сложилась
      // надбавка, а не одну сумму без объяснения.
      services: autoServices.map((s, i) => ({
        nameSnapshot: s.name,
        nameRuSnapshot: s.nameRu,
        nameTmSnapshot: s.nameTm,
        nameTrSnapshot: s.nameTr,
        direction: s.direction,
        chargeType: s.chargeType,
        amount: new Prisma.Decimal(s.amount).toFixed(2),
        total: pricing.serviceTotals[i].toFixed(2),
      })),
      // Скидки-услуги — отдельно: «минус 20% персоналу» снимает деньги, а не
      // добавляет, и в одну сумму с наценками его складывать нельзя.
      serviceDiscount: pricing.serviceDiscounts.toFixed(2),
      deliveryFee: pricing.deliveryFee.toFixed(2),
      bookingFee: pricing.bookingFee.toFixed(2),
      total: pricing.total.toFixed(2),
      // What this basket is close to. A guest 36 short of "25 off from 200"
      // has no way of knowing unless something says so.
      nearly: nearly.map((n) => ({
        promotionId: n.promotionId,
        nameSnapshot: n.nameSnapshot,
        nameRuSnapshot: n.nameRuSnapshot,
        nameTmSnapshot: n.nameTmSnapshot,
        typeSnapshot: n.typeSnapshot,
        shortfallAmount: n.shortfallAmount?.toFixed(2) ?? null,
        minOrderAmount: n.minOrderAmount?.toFixed(2) ?? null,
        shortfallUnits: n.shortfallUnits,
        rewardUnits: n.rewardUnits,
        // What to add, when the offer names one dish rather than a category.
        addDishId: n.addDishId,
      })),
      currency: 'TMT',
    };
  }

  /// What one dish line costs, and the dish and extras behind it.
  ///
  /// Separate from writing the line so a basket can be priced without being
  /// sent: `POST /orders/quote` runs exactly this, and a till showing one
  /// price while the order is written at another is the thing worth going to
  /// some trouble to prevent.
  private async priceDishLine(branchId: string, dto: AddItemDto) {
    if (!dto.dishId) httpFail(400, 'dishId is required for a DISH item');
    const dish = await this.prisma.dish.findUnique({
      where: { id: dto.dishId },
      include: { variants: { orderBy: { sortOrder: 'asc' } } },
    });
    if (!dish || dish.branchId !== branchId || dish.deletedAt) {
      httpFail(400, 'dishId does not belong to this branch');
    }
    if (dish!.isActive === false) httpFail(400, `${dish!.nameEn} is currently inactive`);
    if (dish!.deletedAt) httpFail(400, `${dish!.nameEn} is not available`);

    const variant = this.resolveDishVariant(dish!, dto.variantId);
    const extras = await this.resolveDishExtras(dish!.id, dto.extraIds ?? []);
    const extrasTotal = sumMoney(extras.map((e) => e.priceDelta));
    return {
      dish: dish!,
      extras,
      variant,
      unitPrice: round2(money(dish!.price).add(extrasTotal).add(money(variant?.priceDelta ?? 0))),
    };
  }

  /// Which portion of the dish this line is for.
  ///
  /// A dish sold in sizes must be ordered by one of them: "a pizza" is not
  /// something the kitchen can make, and a line without a size would be
  /// charged at the small price and cooked at whatever the cook guessed.
  /// A dish sold one way only takes no portion at all.
  private resolveDishVariant(
    dish: {
      nameEn: string;
      variants: {
        id: string;
        nameEn: string;
        nameRu: string | null;
        nameTm: string | null;
        priceDelta: Prisma.Decimal;
      }[];
    },
    variantId: string | undefined,
  ) {
    if (dish.variants.length === 0) {
      if (variantId) httpFail(400, `${dish.nameEn} is not sold in portions`);
      return null;
    }
    if (!variantId) {
      httpFail(400, `${dish.nameEn} is sold in portions — choose one`);
    }
    const variant = dish.variants.find((v) => v.id === variantId);
    if (!variant) httpFail(400, `That portion does not belong to ${dish.nameEn}`);
    return variant!;
  }

  private async addDishItem(
    branchId: string,
    orderId: string,
    dto: AddItemDto,
    quantity: number,
    acceptedAt: Date | null,
    roundNumber = 1,
    sortOrder = 0,
    /// Кто добавил строку — сотрудник, на чьём устройстве её внесли. Гость
    /// с сайта или стола — null.
    addedBy: string | null = null,
  ) {
    const { dish, extras, variant, unitPrice } = await this.priceDishLine(branchId, dto);

    await this.prisma.orderItem.create({
      data: {
        orderId,
        roundNumber,
        sortOrder,
        lockedAt: acceptedAt,
        addedBy,
        itemType: 'DISH',
        dishId: dish.id,
        kitchenStationId: dish.kitchenStationId,
        ...nameSnapshots(dish),
        priceSnapshot: dish.price,
        imageIdSnapshot: dish.imageId,
        // Which size, as an id: the names below are for the receipt, and a
        // deduction that matched them by name would switch recipes the day a
        // cafe renamed a portion (card #131).
        variantId: variant?.id ?? null,
        // The portion is snapshotted like the name and the price, in all
        // three languages: renaming "Large" to "XL" tomorrow must not rewrite
        // what was sold today, and the ticket prints in its printer's tongue.
        variantName: variant?.nameEn ?? null,
        variantNameRu: variant?.nameRu ?? null,
        variantNameTm: variant?.nameTm ?? null,
        variantPriceDelta: variant ? money(variant.priceDelta) : null,
        quantity,
        unitPrice,
        totalPrice: round2(unitPrice.mul(quantity)),
        note: dto.note,
        extras: {
          create: extras.map((e) => ({
            extraId: e.id,
            ...nameSnapshots(e),
            priceDelta: e.priceDelta,
          })),
        },
      },
    });
  }

  private async addComboItem(
    branchId: string,
    orderId: string,
    dto: AddItemDto,
    quantity: number,
    acceptedAt: Date | null,
    roundNumber = 1,
    sortOrder = 0,
    /// Кто добавил строку — сотрудник, на чьём устройстве её внесли. Гость
    /// с сайта или стола — null.
    addedBy: string | null = null,
  ) {
    if (!dto.comboId) httpFail(400, 'comboId is required for a COMBO item');
    const { slotBuilds, unitPrice, basePrice, comboNames, imageId } = await this.buildComboSlots(
      branchId,
      dto.comboId,
      dto.comboSlotSelections ?? [],
    );

    await this.prisma.orderItem.create({
      data: {
        orderId,
        roundNumber,
        sortOrder,
        lockedAt: acceptedAt,
        addedBy,
        itemType: 'COMBO',
        comboId: dto.comboId,
        ...nameSnapshots(comboNames),
        priceSnapshot: basePrice,
        imageIdSnapshot: imageId,
        quantity,
        unitPrice,
        totalPrice: round2(unitPrice.mul(quantity)),
        note: dto.note,
        comboSlots: {
          create: slotBuilds.map((s) => ({
            comboSlotId: s.comboSlotId,
            nameSnapshot: s.nameSnapshot,
            nameRuSnapshot: s.nameRuSnapshot,
            nameTmSnapshot: s.nameTmSnapshot,
            options: {
              create: s.options.map((o) => ({
                dishId: o.dishId,
                nameSnapshot: o.nameSnapshot,
                nameRuSnapshot: o.nameRuSnapshot,
                nameTmSnapshot: o.nameTmSnapshot,
                priceDelta: o.priceDelta,
                pick: o.pick,
                extras: { create: o.extras },
              })),
            },
          })),
        },
      },
    });
  }

  private async resolveDishExtras(dishId: string, extraIds: string[]) {
    if (!extraIds.length) return [] as { id: string; nameEn: string; priceDelta: Prisma.Decimal }[];
    const offered = await this.prisma.dishExtra.findMany({
      where: { dishId, extraId: { in: extraIds } },
      include: { extra: true },
    });
    if (offered.length !== new Set(extraIds).size) {
      httpFail(400, 'One or more extras are not offered on this dish');
    }
    return offered.map((o) => o.extra);
  }

  private async buildComboSlots(
    branchId: string,
    comboId: string,
    selections: {
      comboSlotId: string;
      picks?: { dishId: string; extraIds?: string[] }[];
      dishIds?: string[];
    }[],
  ) {
    const combo = await this.prisma.combo.findUnique({
      where: { id: comboId },
      include: { slots: { include: { options: { include: { dish: true } } } } },
    });
    if (!combo || combo.branchId !== branchId || combo.deletedAt) {
      httpFail(400, 'comboId does not belong to this branch');
    }
    if (combo!.isActive === false) {
      httpFail(400, `${combo!.nameEn} is currently inactive`);
    }

    const selectionsBySlot = new Map(selections.map((s) => [s.comboSlotId, s]));
    let optionsTotal = ZERO;
    type Snapshots = {
      nameSnapshot: string;
      nameRuSnapshot: string | null;
      nameTmSnapshot: string | null;
    };

    type OptionBuild = {
      dishId: string;
      priceDelta: Prisma.Decimal;
      pick: number;
      extras: ({ extraId: string; priceDelta: Prisma.Decimal } & Snapshots)[];
    } & Snapshots;

    const slotBuilds: ({ comboSlotId: string; options: OptionBuild[] } & Snapshots)[] = [];

    for (const slot of combo!.slots) {
      const selection = selectionsBySlot.get(slot.id);
      if (!selection) {
        if (slot.isRequired) httpFail(400, `Slot "${slot.nameEn}" is required`);
        continue;
      }

      const picks =
        selection.picks?.map((p) => ({ dishId: p.dishId, extraIds: p.extraIds ?? [] })) ??
        selection.dishIds?.map((dishId) => ({ dishId, extraIds: [] as string[] }));

      if (!picks?.length) {
        httpFail(400, `Slot "${slot.nameEn}" needs picks or dishIds`);
      }
      if (picks!.length !== slot.quantity) {
        httpFail(400, `Slot "${slot.nameEn}" needs exactly ${slot.quantity} pick(s)`);
      }

      const options: OptionBuild[] = [];

      for (let index = 0; index < picks!.length; index++) {
        const pick = picks![index];
        const option = slot.options.find((o) => o.dishId === pick.dishId);
        if (!option) httpFail(400, `Dish is not a valid option for slot "${slot.nameEn}"`);
        if (option!.dish.isActive === false) {
          httpFail(400, `${option!.dish.nameEn} is currently inactive`);
        }
        if (option!.dish.deletedAt) {
          httpFail(400, `${option!.dish.nameEn} is not available`);
        }

        let extras: ({ extraId: string; priceDelta: Prisma.Decimal } & Snapshots)[] = [];
        if (pick.extraIds.length) {
          const offered = await this.resolveDishExtras(pick.dishId, pick.extraIds);
          extras = offered.map((e) => ({
            extraId: e.id,
            ...nameSnapshots(e),
            priceDelta: e.priceDelta,
          }));
        }

        const extrasTotal = sumMoney(extras.map((e) => e.priceDelta));
        optionsTotal = optionsTotal.add(option!.priceDelta).add(extrasTotal);

        options.push({
          dishId: pick.dishId,
          ...nameSnapshots(option!.dish),
          priceDelta: option!.priceDelta,
          pick: index + 1,
          extras,
        });
      }

      slotBuilds.push({ comboSlotId: slot.id, ...nameSnapshots(slot), options });
    }

    return {
      slotBuilds,
      unitPrice: round2(money(combo!.basePrice).add(optionsTotal)),
      basePrice: combo!.basePrice,
      comboNames: combo!,
      imageId: combo!.imageId,
    };
  }

  // ---------------------------------------------------------------------
  // Totals
  // ---------------------------------------------------------------------

  /// Recomputes an order's money: item subtotal, auto-applied promotions
  /// (rewritten into the order_promotions ledger each time), tax, and total.
  /// The whole pass runs in one Serializable transaction so the global
  /// max_uses gate can't be raced past by two orders claiming the last use.
  /// Which promotions this order earns, and off which line each one's money
  /// came off.
  ///
  /// Shared by the recompute that prices an order and by the bill that splits
  /// it: a part-bill has to know not only how much came off but what it came
  /// off, and the only way for those two to agree is to ask the same engine
  /// the same question.
  private async evaluatePromotions(
    client: PromotionReader,
    args: {
      orderId: string;
      branchId: string;
      billable: BillableLine[];
      subtotal: Prisma.Decimal;
      /// Also report the promotions this basket is close to. Only the quote
      /// asks for it: an order that exists has been priced, and telling a
      /// cashier what a closed bill nearly earned helps nobody.
      includeNearly?: boolean;
    },
  ): Promise<{ applied: AppliedPromotion[]; nearly: UnmetPromotion[] }> {
    const { orderId, branchId, billable, subtotal } = args;
    if (billable.length === 0) return { applied: [], nearly: [] };

    // Category membership for each line — promotions target dishes,
    // combos, or the categories they belong to.
    const dishIds = billable.filter((i) => i.dishId).map((i) => i.dishId!);
    const comboIds = billable.filter((i) => i.comboId).map((i) => i.comboId!);
    const [dishCats, comboCats] = await Promise.all([
      dishIds.length
        ? client.dishCategory.findMany({ where: { dishId: { in: dishIds } } })
        : Promise.resolve([]),
      comboIds.length
        ? client.comboCategory.findMany({ where: { comboId: { in: comboIds } } })
        : Promise.resolve([]),
    ]);
    const dishCatMap = new Map<string, Set<string>>();
    for (const dc of dishCats) {
      (dishCatMap.get(dc.dishId) ?? dishCatMap.set(dc.dishId, new Set()).get(dc.dishId)!).add(
        dc.categoryId,
      );
    }
    const comboCatMap = new Map<string, Set<string>>();
    for (const cc of comboCats) {
      (
        comboCatMap.get(cc.comboId) ?? comboCatMap.set(cc.comboId, new Set()).get(cc.comboId)!
      ).add(cc.categoryId);
    }

    const lines: PromoLine[] = billable.map((i) => ({
      itemId: i.id,
      itemType: i.itemType,
      dishId: i.dishId,
      comboId: i.comboId,
      categoryIds:
        (i.itemType === 'DISH'
          ? dishCatMap.get(i.dishId ?? '')
          : comboCatMap.get(i.comboId ?? '')) ?? new Set<string>(),
      unitPrice: i.unitPrice,
      quantity: i.quantity,
    }));

    const promotions = await client.promotion.findMany({
      where: { branchId, isActive: true },
      include: { targets: true },
    });
    const enginePromotions: EnginePromotion[] = promotions.map((p) => ({
      id: p.id,
      nameEn: p.nameEn,
      nameRu: p.nameRu,
      nameTm: p.nameTm,
      type: p.type,
      scope: p.scope,
      percent: p.percent,
      amount: p.amount,
      maxDiscountAmount: p.maxDiscountAmount,
      maxRewardSets: p.maxRewardSets,
      startsAt: p.startsAt,
      endsAt: p.endsAt,
      daysOfWeek: p.daysOfWeek,
      timeFromMinutes: p.timeFromMinutes,
      timeToMinutes: p.timeToMinutes,
      minOrderAmount: p.minOrderAmount,
      maxUses: p.maxUses,
      priority: p.priority,
      isExclusive: p.isExclusive,
      targets: p.targets.map((t) => ({
        role: t.role,
        dishId: t.dishId,
        categoryId: t.categoryId,
        comboId: t.comboId,
        quantity: t.quantity,
        discountPercent: t.discountPercent,
      })),
    }));

    // Uses already recorded on OTHER orders — the global max_uses gate.
    const usageRows = await client.orderPromotion.groupBy({
      by: ['promotionId'],
      where: { orderId: { not: orderId }, promotionId: { not: null } },
      _count: { _all: true },
    });
    const usageByPromotion = new Map<string, number>();
    for (const u of usageRows) {
      if (u.promotionId) usageByPromotion.set(u.promotionId, u._count._all);
    }

    const input = {
      now: new Date(),
      subtotal,
      lines,
      promotions: enginePromotions,
      usageByPromotion,
    };

    return {
      applied: computeAppliedPromotions(input),
      nearly: args.includeNearly ? unmetPromotions(input) : [],
    };
  }

  private async recomputeTotals(orderId: string) {
    await this.prisma.$transaction(
      (tx) => this.recomputeTotalsIn(tx, orderId),
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
  }

  /// The body of [recomputeTotals], on a transaction the caller already has —
  /// so a change that moves lines between two orders can reprice both before
  /// anybody sees either.
  private async recomputeTotalsIn(tx: Prisma.TransactionClient, orderId: string) {
    {
      {
        const order = await tx.order.findUniqueOrThrow({
          where: { id: orderId },
          include: { items: true },
        });
        const branch = await tx.branch.findUniqueOrThrow({ where: { id: order.branchId } });

        // A refused line only leaves the bill once a cashier has written it
        // off; one they decided the guest still pays for stays. Before this
        // existed every line was summed, so a cancelled dish was still
        // charged for.
        const billable = order.items.filter(isBillable);
        const subtotal = round2(sumMoney(billable.map((i) => i.totalPrice)));

        const { applied } = await this.evaluatePromotions(tx, {
          orderId,
          branchId: order.branchId,
          billable,
          subtotal,
        });

        // What each line came down to, stored with the line. The engine shares
        // an item-scope offer out over the dishes it came off, and that
        // attribution used to die with the evaluation — leaving the card and
        // the paper able to print only the gross price of a dish an offer had
        // already made cheaper.
        //
        // Only lines whose figure actually moved are written: every update to
        // a synced table puts a row in the outbox, and a reprice that touched
        // every line of every order would push the same numbers across the
        // wire all day.
        const lineDiscounts = discountByLine(applied);
        for (const item of order.items) {
          const next = lineDiscounts.get(item.id) ?? ZERO;
          if (!money(item.discountAmount).equals(next)) {
            await tx.orderItem.update({
              where: { id: item.id },
              data: { discountAmount: next },
            });
          }
        }

        // Rewrite the ledger for this order to match the fresh evaluation.
        await tx.orderPromotion.deleteMany({ where: { orderId } });
        if (applied.length) {
          await tx.orderPromotion.createMany({
            data: applied.map((a) => ({
              orderId,
              promotionId: a.promotionId,
              nameSnapshot: a.nameSnapshot,
              nameRuSnapshot: a.nameRuSnapshot,
              nameTmSnapshot: a.nameTmSnapshot,
              typeSnapshot: a.typeSnapshot,
              discountAmount: a.discountAmount,
            })),
          });
        }

        // Обслуживание переехало в услуги: оно стоит на заказе отдельной
        // строкой `order_service_charges` и считается вместе с остальными.
        // Колонки `tax_percent`/`tax_total` остаются ради старых заказов и
        // старых боксов, но новым заказам писать в них нечего.
        const taxPercent = 0;
        const serviceChargeApplied = null;
        // The same arithmetic the till is answered with when it prices a
        // basket that has not been sent (`POST /orders/quote`). One function,
        // so the figure a cashier reads out cannot drift from the one the
        // guest is charged.
        // What delivery costs is the branch's to say, and it is re-read on
        // every repricing rather than frozen at the first dish: a basket that
        // grows past the free-delivery line has to stop being charged for the
        // trip, and one that shrinks back under it has to start again.
        // Цена, поставленная кассиром руками, пересчёт переживает: он
        // затирал бы её ценой филиала при первом же изменении корзины, и
        // сказанное кассиром не доживало бы до счёта.
        const deliveryFee =
          order.orderType === 'DELIVERY'
            ? order.deliveryFeeOverride != null
              ? money(order.deliveryFeeOverride)
              : money(deliveryFeeFor(branch, Number(subtotal)))
            : ZERO;
        // Услуги читаются внутри той же транзакции: кассир мог поставить
        // или снять одну, пока корзина считалась.
        const services = await tx.orderServiceCharge.findMany({
          where: { orderId },
          orderBy: { createdAt: 'asc' },
        });
        const { discountTotal, taxTotal, total, serviceTotals } = priceOrder({
          subtotal,
          applied,
          maxOrderDiscountPercent: branch.maxOrderDiscountPercent,
          taxPercent,
          deliveryFee,
          bookingFee: order.bookingFee,
          services,
          // «По закупочной»: себестоимость техкарт считается только тогда,
          // когда она нужна — это несколько запросов к журналу склада.
          costTotal: services.some((s) => s.atCost)
            ? (await this.stock.orderCost(tx, orderId)).cost
            : null,
        });
        // Процентная услуга стоит столько, сколько стоила еда в этот момент:
        // дописали блюдо — «минус 20%» выросли вместе со счётом.
        for (let i = 0; i < services.length; i++) {
          if (services[i].total.equals(serviceTotals[i])) continue;
          await tx.orderServiceCharge.update({
            where: { id: services[i].id },
            data: { total: serviceTotals[i] },
          });
        }

        // A bill already printed is void the moment the total moves — a guest
        // who orders a dessert after asking for the bill must not be charged
        // the old figure. Clearing the stamp puts the cashier back on the
        // "print the bill" step, so the paper in their hand matches the sum.
        const billStillValid = order.total.equals(total) ? order.billRequestedAt : null;

        await tx.order.update({
          where: { id: orderId },
          data: {
            subtotal,
            discountTotal,
            taxTotal,
            total,
            deliveryFee,
            taxPercent: serviceChargeApplied,
            billRequestedAt: billStillValid,
            // The paper and the figure it asked for go together.
            billAmount: billStillValid === null ? null : order.billAmount,
            updatedAt: new Date(),
          },
        });
      }
    }
  }

  // ---------------------------------------------------------------------
  // Shared helpers
  // ---------------------------------------------------------------------

  /// The table's single live order (PENDING/OPEN/in-service), or null. Closed
  /// and cancelled orders don't count — those free the table for a new one.

  /// Next order number for a shift, allocated atomically.
  ///
  /// The old `count(orders in shift) + 1` was read outside any transaction, so
  /// two waiters submitting at the same moment both saw N and both wrote N+1 —
  /// one shift, two orders called "#7". Incrementing the counter on the shift
  /// row takes a row lock, so concurrent creates queue on it and each leaves
  /// with its own number. Must be called on the same `tx` that inserts the
  /// order, or the number can be burnt without an order to carry it.
  /// Every running order number a typed number can mean.
  ///
  /// Above the public cycle it is the running number itself. Within it, the
  /// public number stands for n, n+100, n+200… up to the highest number the
  /// branch has used — bounded, so a branch that never closes a shift does
  /// not grow the query without end.
  private async orderNumbersFor(branchId: string, typed: number): Promise<number[]> {
    if (!Number.isSafeInteger(typed) || typed < 1) return [];
    if (typed > PUBLIC_ORDER_CYCLE) return [typed];
    const top = await this.prisma.order.aggregate({
      where: { branchId },
      _max: { orderNumber: true },
    });
    const max = Math.max(typed, top._max.orderNumber ?? typed);
    const numbers: number[] = [];
    // Newest first, so the bound cuts the oldest, never the latest.
    const highest = typed + Math.floor((max - typed) / PUBLIC_ORDER_CYCLE) * PUBLIC_ORDER_CYCLE;
    for (let n = highest; n >= typed && numbers.length < 1000; n -= PUBLIC_ORDER_CYCLE) {
      numbers.push(n);
    }
    return numbers;
  }

  private async nextOrderNumber(
    tx: Prisma.TransactionClient,
    shiftId: string,
  ): Promise<number> {
    const rows = await tx.$queryRaw<{ last_order_number: number }[]>`
      UPDATE "shifts"
         SET "last_order_number" = "last_order_number" + 1
       WHERE "id" = ${shiftId}::uuid
      RETURNING "last_order_number"
    `;
    if (rows.length === 0) {
      httpFail(400, 'Shift not found while allocating an order number');
    }
    return Number(rows[0].last_order_number);
  }

  /// Push an order change to the staff who care about it: the waiters assigned
  /// to its table, plus every active cashier and branch admin.
  ///
  /// Public because settling a bill closes an order too, and PaymentsService
  /// has to announce that — until it did, a waiter's floor plan kept showing a
  /// table as occupied until they pulled to refresh.
  ///
  /// The work itself lives in OrderEventsService: the kitchen pushes through
  /// the same door when a dish is accepted or comes up ready, and neither
  /// module should have to reach into the other to do it.
  async notifyOrderChanged(
    order: { id?: string; branchId: string; tableId: string | null; fromTableId?: string | null },
    type: OrderEventType,
    payload: unknown,
  ): Promise<void> {
    await this.events.orderChanged(order, type, payload);
    if (order.id) this.events.kitchenQueueChanged(order.branchId, order.id);
  }

  tableLessCounts(branchId: string): Promise<TableLessCounts> {
    return this.events.tableLessCounts(branchId);
  }

  /// The order itself, rows as the database has them — the image relation
  /// included, because whoever is building a response decides what to do with
  /// it. [findActiveOrderForTable] hands back the mapped version every app
  /// expects; the guest tablet's own response builds its own shape.
  /// «The» order of a table — the one dishes sent to the table go onto. A
  /// table may also hold bills split off its main one (split_from_order_id);
  /// those are the cashier's, and a waiter's or guest's next round must not
  /// land on them. So the main bill answers first, and a split-off one only
  /// when the main bill is already closed and guests are still sitting.
  private async activeOrderRowForTable(tableId: string) {
    const live = { tableId, orderStatus: { notIn: ['CLOSED', 'CANCELLED'] as OrderStatus[] } };
    return (
      (await this.prisma.order.findFirst({
        where: { ...live, splitFromOrderId: null },
        include: ORDER_INCLUDE,
        orderBy: { createdAt: 'desc' },
      })) ??
      (await this.prisma.order.findFirst({
        where: live,
        include: ORDER_INCLUDE,
        orderBy: { createdAt: 'desc' },
      }))
    );
  }

  private async findActiveOrderForTable(tableId: string) {
    const order = await this.activeOrderRowForTable(tableId);
    // The derived per-line fields, same as every other order response. Without
    // them the waiter app read every line as PENDING and could not tell a
    // refused dish from a waiting one — this was the only endpoint returning
    // the raw row.
    if (!order) return null;
    const [named] = await withAuthorNames(this.prisma, await withItemStatuses(this.prisma, [order]));
    return named;
  }

  private async findOwned(id: string, branchId: string) {
    const order = await this.prisma.order.findUnique({ where: { id }, include: ORDER_INCLUDE });
    if (!order || order.branchId !== branchId) {
      throw new NotFoundException('Order not found');
    }
    const [named] = await withAuthorNames(this.prisma, await withItemStatuses(this.prisma, [order]));
    return named;
  }

  private async isWaiterRole(roleId: string): Promise<boolean> {
    const role = await this.prisma.role.findUnique({ where: { id: roleId } });
    return role?.name === 'WAITER';
  }

  /// PENDING edits (and accept) are restricted for waiters to their tables.
  /// OPEN keeps the broader orders.create permission check only.
  /// A waiter may fix an order right up to the moment they accept it, and not
  /// after. Before acceptance the order is still being taken — a guest saying
  /// "make that two" is ordinary service. Once accepted it is a placed order,
  /// and quietly editing it afterwards is what this guards against.
  ///
  /// Cashiers and admins are unaffected, so genuine mistakes found later still
  /// have a way to be fixed.
  private async assertMayEditItems(
    ctx: RequestContext,
    order: { orderStatus: string },
  ): Promise<void> {
    if (!(await this.isWaiterRole(ctx.roleId))) return;
    if (order.orderStatus === 'PENDING') return;
    httpFail(
      403,
      'Waiters can change an order until they accept it; after that only a cashier can',
    );
  }

  /// Снять принятое блюдо официант может, только если это разрешает филиал
  /// (branches.waiter_can_cancel_accepted, Расул, 24 дек 2026).
  ///
  /// Непринятая строка сюда не относится: кухня её не видела, и снять её —
  /// часть приёма заказа ([rejectPendingItems]). Кассира и администратора
  /// выключатель не касается, и официанта с личным правом `orders.cancel`
  /// тоже: ему это разрешили поимённо.
  ///
  /// Текст отказа по-русски: старое приложение официанта показывает его как
  /// есть. Новое узнаёт отказ по коду и говорит на своём языке.
  private async assertWaiterMayCancel(
    ctx: RequestContext,
    item: { lockedAt: Date | null },
  ): Promise<void> {
    if (!item.lockedAt) return;
    if (!(await this.isWaiterRole(ctx.roleId))) return;
    const branch = await this.prisma.branch.findUnique({
      where: { id: ctx.branchId },
      select: { waiterCanCancelAccepted: true },
    });
    if (branch?.waiterCanCancelAccepted !== false) return;
    if (await hasPermission(this.prisma, ctx, 'orders.cancel')) return;
    throw new ForbiddenException({
      statusCode: 403,
      message: 'Блюдо уже принято — отменить его может только касса или администратор',
      error: 'WAITER_CANCEL_OFF',
    });
  }

  private async assertCanEditOrder(
    ctx: RequestContext,
    order: { orderStatus: string; tableId: string | null },
  ): Promise<void> {
    if (order.orderStatus !== 'PENDING') return;
    await this.assertWaiterAssignedToOrderTable(ctx, order.tableId);
  }

  /// Waiters may only touch PENDING orders on tables they are assigned to.
  /// Other roles (BRANCH_ADMIN, CASHIER, …) skip this check.
  private async assertWaiterAssignedToOrderTable(
    ctx: RequestContext,
    tableId: string | null,
  ): Promise<void> {
    if (!(await this.isWaiterRole(ctx.roleId))) return;
    if (!tableId) {
      httpFail(403, 'Waiters can only act on orders for an assigned table');
    }
    const assignment = await this.prisma.waiterTableAssignment.findUnique({
      where: { tableId_waiterId: { tableId: tableId!, waiterId: ctx.userId } },
    });
    if (!assignment) {
      httpFail(403, 'You are not assigned to this table');
    }
  }

  private requireStatus(
    order: { orderStatus: string },
    allowed: string[],
    message: string,
  ): void {
    if (!allowed.includes(order.orderStatus)) {
      httpFail(400, message);
    }
  }
}

/// Блюда для журнала действий: по-русски, с порцией, сколько.
function briefItems(
  items: readonly {
    nameSnapshot: string;
    nameRuSnapshot?: string | null;
    variantName?: string | null;
    variantNameRu?: string | null;
    quantity: number;
  }[],
) {
  return items.map((i) => {
    const portion = i.variantNameRu ?? i.variantName;
    return {
      name: i.nameRuSnapshot ?? i.nameSnapshot,
      qty: i.quantity,
      ...(portion ? { portion } : {}),
    };
  });
}

/// Заметка заказа «с собой»/доставки, пробитого с планшета за столом:
/// «Со стола 4», а под ней — то, что написал гость.
export function fromTableNote(tableName: string, guestNote?: string | null): string {
  // Столы зовут и «4», и «Стол 4», и «VIP 1»: «Со стола Стол 4» не пишем.
  const name = tableName.trim().replace(/^стол\s*/i, '');
  const head = /^\d/.test(name) ? `Со стола ${name}` : `Со стола: ${name}`;
  const rest = guestNote?.trim();
  return (rest ? `${head}\n${rest}` : head).slice(0, MAX_NOTE_LENGTH);
}

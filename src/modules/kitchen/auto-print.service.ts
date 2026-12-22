import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { PrismaService } from '../../common/prisma/prisma.service';
import { OrderEventsService } from '../realtime/order-events.service';
import { RealtimeGateway } from '../realtime/realtime.gateway';
import { KitchenService } from './kitchen.service';
import { detached } from '../../common/detached';

/// How long the order has to sit still before its ticket goes out.
///
/// None by default: the kitchen should see a walk-in the moment it is ordered,
/// and half a minute of nothing happening is half a minute the pass is not
/// cooking. The pause existed because a waiter tapping dishes one after
/// another would have produced a slip per dish — the waiter's app now sends
/// the whole tray in one request, so there is nothing left to batch.
///
/// KITCHEN_TICKET_QUIET_MS brings it back for anyone who still adds dishes one
/// at a time.
/// Read per call rather than at import, so a test can set it around the app it
/// builds.
function quietPeriodMs(): number {
  return Number(process.env.KITCHEN_TICKET_QUIET_MS ?? 0);
}

/// A printer that is merely unplugged for a moment should not cost the kitchen
/// the order, so a failed ticket is retried before anyone is told.
const RETRY_DELAYS_MS = [5_000, 15_000, 60_000];

/// После трёх попыток касса узнаёт, что тикет не вышел, — но бокс не сдаётся.
/// Lounge, 10 Dec 2026: сеть легла надолго, а когда вернулась, тикеты так и не
/// пришли — заказ, о котором уже сказали кассе, больше не печатался никогда.
/// Теперь он стоит в очереди и уходит, как только принтер ответит, пока заказ
/// не закрыт и не отменён.
const KEEP_TRYING_MS = 30_000;

/// Backstop for anything the in-memory timers lost — a restart mid-pause, or a
/// retry schedule that never got to run.
const SWEEP_INTERVAL_MS = 120_000;

/// How long before the time a guest asked for («к 18:30») the kitchen gets
/// the order. Rasul, 6 Dec 2026: half an hour.
/// SCHEDULED_KITCHEN_LEAD_MINUTES moves it; read per call, like the quiet period.
export function scheduledLeadMs(): number {
  return Number(process.env.SCHEDULED_KITCHEN_LEAD_MINUTES ?? 30) * 60_000;
}

/// When the kitchen hears about an order taken for a time — null when now.
/// Only an order the kitchen has never seen waits: a dish added after it
/// went out goes out like any other.
export function heldUntil(
  order: { scheduledFor?: Date | null; sentAt?: Date | null },
  now = Date.now(),
): Date | null {
  if (!order.scheduledFor || order.sentAt) return null;
  const due = order.scheduledFor.getTime() - scheduledLeadMs();
  return now < due ? new Date(due) : null;
}

/// Сколько бокс ещё пытается допечатать чек, который не вышел.
///
/// Lounge Bar, 22 дек 2026: заказ №139 вчера ушёл на кухню, чек на принтер
/// Sushi не вышел, блюдо всё равно приготовили, а заказ так и остался
/// открытым. Бокс пытался допечатать строку всю ночь, и на следующий день,
/// когда принтер ответил, кухня получила вчерашний заказ. Через шесть часов
/// чек уже не новость для кухни, а путаница: его больше не печатаем.
/// KITCHEN_REPRINT_HOURS двигает окно; читается при каждом вызове.
export function reprintWindowMs(): number {
  return Number(process.env.KITCHEN_REPRINT_HOURS ?? 6) * 3_600_000;
}

/// Строка, которую кухня ещё не видела и которую есть смысл печатать.
///
/// Кроме «не напечатана, принята, не снята»: кухня её ещё не трогала
/// (повар, начавший блюдо по экрану, бумага уже ни к чему) и она не старше
/// окна. Окно считается от времени заказа «ко времени», если оно есть:
/// предзаказ на завтра заводят сегодня, и он должен выйти завтра.
export function printableLine(
  line: { printedAt: Date | null; lockedAt: Date | null; cancelledAt: Date | null; kitchenStatus: string; createdAt: Date },
  order: { scheduledFor?: Date | null },
  now = Date.now(),
): boolean {
  if (line.printedAt || !line.lockedAt || line.cancelledAt) return false;
  if (line.kitchenStatus !== 'PENDING') return false;
  const from = Math.max(line.createdAt.getTime(), order.scheduledFor ? order.scheduledFor.getTime() - scheduledLeadMs() : 0);
  return now - from <= reprintWindowMs();
}

/// A held order is looked at again at least this often, so a timer never has
/// to span days (setTimeout overflows past 24.8 of them).
const HELD_RECHECK_MS = 3_600_000;

/// Sends kitchen tickets on its own: a short pause after the last dish is
/// added, everything not yet printed goes out and the order moves to
/// SENT_TO_KITCHEN. Nobody presses a button.
///
/// Timers live in this process only, which is fine here — the README's whole
/// premise is a single NestJS process on one in-cafe box — but a restart
/// during the pause would strand an order, so [sweep] re-finds them.
@Injectable()
export class AutoPrintService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AutoPrintService.name);
  private readonly pending = new Map<string, NodeJS.Timeout>();
  private readonly attempts = new Map<string, number>();

  /// Orders whose retries ran out and whose staff have already been told.
  /// Without this the sweeper picks them straight back up and raises the same
  /// alarm every couple of minutes for as long as the printer stays down.
  private readonly alerted = new Set<string>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly kitchen: KitchenService,
    private readonly realtime: RealtimeGateway,
    private readonly events: OrderEventsService,
  ) {}

  /// The sweeper, kept so it can be stopped again.
  private sweeper: NodeJS.Timeout | null = null;

  onModuleInit(): void {
    this.sweeper = setInterval(() => {
      detached(this.logger, 'auto-print sweep', this.sweep());
    }, SWEEP_INTERVAL_MS);
    this.sweeper.unref();
  }

  /// Stops both clocks this service keeps.
  ///
  /// `unref()` only lets the process exit; it does not stop the timer while
  /// the process is alive, and neither does closing the app the service
  /// belongs to. A sweeper left behind goes on reading the database every
  /// two minutes with the Prisma client of an application nobody is using —
  /// and, finding orders whose ticket has not gone out, prints them. In the
  /// cafe that is invisible: the box runs one application until it is
  /// restarted. In a test run it is one process after another, and the
  /// sweeper of a closed app reached into whichever suite happened to be
  /// running two minutes later, marked its orders printed, and failed it on
  /// something that had nothing to do with printing.
  onModuleDestroy(): void {
    if (this.sweeper) clearInterval(this.sweeper);
    this.sweeper = null;
    for (const timer of this.pending.values()) clearTimeout(timer);
    this.pending.clear();
  }

  /// Restart the quiet period for an order. Called every time its contents
  /// change, so a waiter still adding dishes keeps pushing the ticket back.
  schedule(orderId: string, delayMs: number = quietPeriodMs()): void {
    // Fresh activity on the order is a reason to try again, and to let staff
    // be told again if it still cannot print.
    this.alerted.delete(orderId);

    const existing = this.pending.get(orderId);
    if (existing) clearTimeout(existing);

    const timer = setTimeout(() => {
      this.pending.delete(orderId);
      // Printing can fail for reasons nobody is waiting on — a till whose
      // printer IP points at nothing will refuse the connection — and an
      // unowned rejection ends the process.
      detached(this.logger, `auto-print order ${orderId}`, this.flush(orderId));
    }, delayMs);
    timer.unref();
    this.pending.set(orderId, timer);
  }

  /// Orders being printed right now, and whether another pass was asked for
  /// meanwhile. Two passes over one order at once — a retry timer and a fresh
  /// change landing together — both read the same unprinted lines and both
  /// print them.
  private readonly flushing = new Map<string, boolean>();

  /// The pass running for each order, so a second caller can wait for it.
  private readonly running = new Map<string, Promise<void>>();

  /// Print everything on this order the kitchen has not seen yet.
  ///
  /// A caller arriving while a pass is running asks for another and waits
  /// for both: it used to return at once, before the paper was out — the
  /// till's seat button and a test alike then read an order not yet printed.
  async flush(orderId: string): Promise<void> {
    const inFlight = this.running.get(orderId);
    if (inFlight) {
      this.flushing.set(orderId, true);
      return inFlight;
    }
    const run = this.runPasses(orderId);
    this.running.set(orderId, run);
    try {
      await run;
    } finally {
      this.running.delete(orderId);
    }
  }

  private async runPasses(orderId: string): Promise<void> {
    for (;;) {
      this.flushing.set(orderId, false);
      try {
        await this.flushOnce(orderId);
      } catch (err) {
        this.flushing.delete(orderId);
        throw err;
      }
      const again = this.flushing.get(orderId) === true;
      this.flushing.delete(orderId);
      if (!again) return;
    }
  }

  private async flushOnce(orderId: string): Promise<void> {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: {
        items: {
          // Unprinted *and* accepted. A guest who adds a dessert to an order
          // the kitchen already has does not get to send it themselves — a
          // waiter accepts it first, and that is what stamps lockedAt.
          //
          // И не снятое. Строка, которую приняли, а потом сняли до того, как
          // вышла бумага, печататься не должна: кухня получила бы заказ на
          // блюдо, которое уже отменили, и узнала бы об этом только из
          // стоп-тикета следом.
          where: { printedAt: null, lockedAt: { not: null }, cancelledAt: null },
          include: { extras: true, comboSlots: { include: { options: { include: { extras: true } } } } },
          orderBy: { sortOrder: 'asc' },
        },
      },
    });
    // Кухня уже взялась за строку или чек давно устарел — не печатаем (см. printableLine).
    if (order) order.items = order.items.filter((i) => printableLine(i, order));

    // Nothing to do for an order that was cancelled, closed, or whose items
    // were all printed by an earlier run.
    if (!order || order.items.length === 0) return;
    if (['CANCELLED', 'CLOSED'].includes(order.orderStatus)) return;
    // A guest's order is not the kitchen's problem until a waiter takes it.
    if (order.orderStatus === 'PENDING') return;

    // Ко времени: the kitchen hears half an hour before it, not now. A timer
    // wakes this again then; the time may have moved by that moment, and the
    // order may have been cancelled — both are read afresh.
    const until = heldUntil(order);
    if (until) {
      const wait = Math.min(until.getTime() - Date.now(), HELD_RECHECK_MS);
      const existing = this.pending.get(orderId);
      if (existing) clearTimeout(existing);
      const timer = setTimeout(() => {
        this.pending.delete(orderId);
        detached(this.logger, `auto-print scheduled ${orderId}`, this.flush(orderId));
      }, Math.max(wait, 1_000));
      timer.unref();
      this.pending.set(orderId, timer);
      return;
    }

    // A delivery's courier slip comes out with its first kitchen tickets —
    // the courier may not use the app at all. Once per order; never in the
    // kitchen's way.
    if (order.orderType === 'DELIVERY') {
      this.kitchen.printCourierSlip(order.id).catch(() => undefined);
    }

    // The kitchen screen and the printer are two outputs, not one.
    //
    // This used to wait for paper: the order became SENT_TO_KITCHEN only
    // once a ticket had actually printed, and the screens list orders by
    // sentAt. A branch with no printer — or one whose printer was unplugged
    // — accepted a delivery, a takeaway or a booking and the kitchen never
    // heard about it at all. The food is the kitchen's the moment somebody
    // accepts it; the paper is a separate promise, and it keeps retrying
    // below whether or not it is kept.
    if (order.orderStatus === 'OPEN') {
      const sent = await this.prisma.order.update({
        where: { id: orderId },
        data: { orderStatus: 'SENT_TO_KITCHEN', sentAt: new Date() },
        include: {
          items: {
            include: { extras: true, comboSlots: { include: { options: { include: { extras: true } } } } },
          },
        },
      });
      this.realtime.notifyKitchen(order.branchId, {
        type: 'KITCHEN_QUEUE_CHANGED',
        orderId,
      });
      // И кассе. Принятие и создание заказа отвечают ей раньше, чем сюда
      // доходит очередь: в ответе и в ORDER_UPDATED заказ ещё OPEN и без
      // sentAt, и касса так его и держала. А курьера она предлагает только
      // по sentAt — то же, что проверяет /couriers/assign, — поэтому у
      // принятой доставки кнопки «Назначить» не было, пока что-нибудь ещё
      // не заставляло список перечитаться.
      //
      // Только доставке: больше ничего на кассе от sentAt не зависит, а
      // каждое событие там звенит — столику второй звонок ни к чему.
      // Сбой оповещения не должен стоить кухне бумаги — печать ниже.
      if (sent.orderType === 'DELIVERY') {
        await this.events
          .orderChanged(sent, 'ORDER_UPDATED', sent)
          .catch((err: unknown) =>
            this.logger.warn(`Order #${order.orderNumber}: till not told it reached the kitchen: ${String(err)}`),
          );
      }
    }

    // A line from the website or a booking may have only its English name;
    // the printer prints in its own language (6 Dec 2026).
    await this.kitchen.fillMissingNames(order.items);
    const printedItemIds = await this.kitchen.printTicketsFor(order, order.items);

    if (printedItemIds.length > 0) {
      await this.prisma.orderItem.updateMany({
        where: { id: { in: printedItemIds } },
        data: { printedAt: new Date() },
      });
    }

    const everythingPrinted = printedItemIds.length === order.items.length;

    if (everythingPrinted) {
      this.attempts.delete(orderId);
      this.alerted.delete(orderId);
      this.logger.log(`Order #${order.orderNumber} printed`);
      return;
    }

    await this.handleFailure(orderId, order.orderNumber);
  }

  /// Retry on a widening delay, then tell the cashier's screen. The order stays
  /// where it is — a ticket that never printed must not look like it did.
  private async handleFailure(orderId: string, orderNumber: number): Promise<void> {
    const attempt = (this.attempts.get(orderId) ?? 0) + 1;
    this.attempts.set(orderId, attempt);

    const delay = RETRY_DELAYS_MS[attempt - 1] ?? KEEP_TRYING_MS;
    // Касса слышит об этом один раз — после третьей неудачи; печать идёт дальше.
    if (attempt === RETRY_DELAYS_MS.length + 1 && !this.alerted.has(orderId)) {
      this.logger.error(`Order #${orderNumber}: ticket still not printed, alerting staff; keeps trying`);
      this.alerted.add(orderId);
      await this.alertStaff(orderId, orderNumber);
    }
    this.logger.warn(`Order #${orderNumber}: ticket did not print, retry ${attempt} in ${delay / 1000}s`);
    // Deliberately not schedule(): that resets the attempt count's companion
    // state, and this is a continuation of the same failed run.
    const existing = this.pending.get(orderId);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.pending.delete(orderId);
      detached(this.logger, `auto-print retry ${orderId}`, this.flush(orderId));
    }, delay);
    timer.unref();
    this.pending.set(orderId, timer);
  }

  private async alertStaff(orderId: string, orderNumber: number): Promise<void> {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: { branchId: true, tableId: true },
    });
    if (!order) return;

    const deskStaffIds = (
      await this.prisma.userRole.findMany({
        where: {
          branchId: order.branchId,
          isActive: true,
          role: { isActive: true, name: { in: ['CASHIER', 'BRANCH_ADMIN'] } },
          user: { isActive: true },
        },
        select: { userId: true },
      })
    ).map((r) => r.userId);

    const waiterIds = order.tableId
      ? (
          await this.prisma.waiterTableAssignment.findMany({
            where: { tableId: order.tableId },
            select: { waiterId: true },
          })
        ).map((a) => a.waiterId)
      : [];

    const recipients = [...new Set([...deskStaffIds, ...waiterIds])];
    if (recipients.length === 0) return;

    this.realtime.notifyUsers(recipients, {
      type: 'KITCHEN_PRINT_FAILED',
      orderId,
      orderNumber,
    });
  }

  /// Picks up orders whose ticket never went out — a restart during the quiet
  /// period, or a retry that was scheduled and then lost.
  private async sweep(): Promise<void> {
    const stranded = await this.prisma.order.findMany({
      where: {
        orderStatus: { in: ['OPEN', 'SENT_TO_KITCHEN', 'COOKING', 'READY'] },
        // Items still waiting on a waiter are not stranded tickets; without
        // the lockedAt clause the sweep would re-pick them every two minutes
        // for as long as the guest's addition sat unaccepted.
        items: {
          some: {
            printedAt: null, lockedAt: { not: null }, cancelledAt: null, kitchenStatus: 'PENDING',
            // Грубо по времени строки; точно — printableLine в flush (предзаказы).
            OR: [{ createdAt: { gte: new Date(Date.now() - reprintWindowMs()) } }, { order: { scheduledFor: { not: null } } }],
          },
        },
      },
      select: { id: true },
    });

    for (const order of stranded) {
      if (this.pending.has(order.id)) continue;
      // Не schedule(): тот снимает отметку «касса уже знает», и тревога
      // звенела бы каждый обход, пока принтер лежит. Печатаем — и всё.
      detached(this.logger, `auto-print sweep ${order.id}`, this.flush(order.id));
    }
  }
}

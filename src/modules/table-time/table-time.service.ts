import { ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service';
import { httpFail } from '../../common/utils/http-fail';
import { money, round2, ZERO, type Money } from '../../common/utils/money';
import type { RequestContext } from '../../common/types/request-context';
import { OrderJournalService } from '../order-journal/order-journal.service';
import { publicOrderNumber } from '../../common/utils/public-order-number';
import { guestBillTail, OrdersService, type TimeLine } from '../orders/orders.service';
import { TablesService } from '../tables/tables.service';
import { comparePlaces, shownTables } from '../tables/floor-lists';
import {
  billSession,
  humanMinutes,
  payerTotals,
  roundOf,
  roundsOf,
  withoutCrumbs,
  splitSpans,
  fitsPlace,
  tariffOrLast,
  withRound,
  type Bill,
  type TablePlace,
  type TimeSpan,
  type TimeTariff,
} from './table-time.pricing';
import type {
  CreateTariffDto,
  ExtendSessionDto,
  MoveSessionDto,
  PauseSessionDto,
  SettleDto,
  StartSessionDto,
  UpdateTariffDto,
} from './table-time.dto';

const DEFAULT_TZ = 'Asia/Ashgabat';
/// За сколько минут до конца оплаченного времени касса подсвечивает стол.
export const PREPAID_WARN_MINUTES = 5;

type SessionRow = Prisma.TableSessionGetPayload<Record<string, never>>;

/**
 * Часы, по которым идёт время столов.
 *
 * Обычно это просто текущее время. `TABLE_TIME_SPEED=3` растягивает их втрое
 * — минута реальная даёт три минуты игры, — чтобы за пять минут проверить
 * то, на что иначе нужен вечер: тариф по времени суток, минималку,
 * округление, оплату вперёд, партии (Расул, 16 дек 2026, для теста).
 *
 * Ускорение живёт только в этой функции: сеанс, спаны и деньги считаются из
 * неё, поэтому растягивается всё вместе и ничего не расходится между собой.
 * Без переменной множитель равен единице, так что на боксе кафе поведение
 * прежнее байт в байт; значения вне 1..60 игнорируются.
 */
const TIME_SPEED = (() => {
  const raw = Number(process.env.TABLE_TIME_SPEED);
  return Number.isFinite(raw) && raw >= 1 && raw <= 60 ? raw : 1;
})();

/** Отсчёт ускорения: до него время настоящее, после — идёт быстрее. */
const SPEED_ANCHOR = Date.now();

export function tableTimeNow(): Date {
  if (TIME_SPEED === 1) return new Date();
  return new Date(SPEED_ANCHOR + (Date.now() - SPEED_ANCHOR) * TIME_SPEED);
}

export const tableTimeSpeed = TIME_SPEED;


/**
 * Счётчик стола, как его рисует карточка на плане зала: ровно то, из чего
 * складываются строка «1:40 · 170 м» и подсветка кончившегося оплаченного
 * времени. Минуты и сумму считает бокс; касса между ответами дотикивает
 * секунды от `resumedAt` сама.
 */
/** «18:00» из минут от полуночи — для разговора с кассиром. */
function hhmmOf(minute: number): string {
  const m = ((minute % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

/**
 * Сколько сеанс реально играл: от начала до конца минус паузы.
 *
 * Это не то же, что `minutesBilled`: там минималка и округление тарифа —
 * пять минут игры превращаются в полчаса к оплате. Кассиру у стойки нужны
 * обе цифры, и первой гость спрашивает эту.
 */
export function playedMinutes(row: {
  startedAt: Date;
  endedAt: Date | null;
  pausedSeconds: number;
}): number {
  const end = row.endedAt ?? tableTimeNow();
  const seconds = Math.max(
    0,
    Math.round((end.getTime() - row.startedAt.getTime()) / 1000) - row.pausedSeconds,
  );
  return Math.round(seconds / 60);
}

/** Цена часа стола — на сейчас, по действующему правилу. */
export interface TablePrice {
  pricePerHour: string;
  tariffName: string | null;
}

export interface TableTimer {
  id: string;
  status: string;
  startedAt: string;
  resumedAt: string;
  pausedMinutes: number;
  minutes: number;
  seconds: number;
  amount: string;
  prepaidEndsAt: string | null;
  prepaidWarning: boolean;
  prepaidOver: boolean;
  /// На чей счёт идёт игра: он бывает и у другого стола — там, где едят.
  orderId: string | null;
  orderNumber: number | null;
  orderTableId: string | null;
  orderTableName: string | null;
}

/** Кому уже сделали отдельный счёт за эту игру. */
interface Settled {
  orderId: string;
  orderNumber: number;
  name: string;
  amount: Money;
  paid: boolean;
}

/** Игра целиком — со всеми переносами, как если бы её остановили сейчас. */
interface Game {
  tail: SessionRow;
  chain: SessionRow[];
  tableNames: string;
  bill: Bill;
  settled: Settled[];
  settledTotal: Money;
  remaining: Money;
}

/** Счёт, который ещё можно менять. */
const DEAD = ['CLOSED', 'CANCELLED'];

interface GameBill {
  id: string;
  orderNumber: number;
  total: Money;
  tableId: string | null;
  tableName: string | null;
}

const billPlace = (bill: GameBill | undefined) => ({
  orderId: bill?.id ?? null,
  orderNumber: bill ? publicOrderNumber(bill.orderNumber) : null,
  orderTableId: bill?.tableId ?? null,
  orderTableName: bill?.tableName ?? null,
});

const sum = (amounts: readonly Money[]): Money =>
  round2(amounts.reduce((total, a) => total.add(a), ZERO));

const atLeastZero = (amount: Money): Money => (amount.lt(0) ? ZERO : round2(amount));

/** Сколько человек уходит разом. Касса постарше не спрашивала — значит один. */
const leavingOf = (dto: SettleDto): number => Math.max(1, dto.leaving ?? 1);

/** Сколько бумаг им напечатать. Без выбора — одна, как было всегда. */
const billsOf = (dto: SettleDto): number => Math.max(1, dto.bills ?? 1);

/** Доля уходящего; `whole`/`parts` — когда уходят все и делится весь остаток. */
interface Share {
  sessionId: string;
  name: string;
  amount: Money;
  whole?: Money;
  parts?: number;
}

/**
 * Сколько за игру платит чек на `heads` человек, когда до него рассчитали
 * `gone`.
 *
 * Обычно это доля, умноженная на людей. Но когда уходят все, округлённые
 * доли не складываются в счёт: 86.67 на пятерых — это 5 × 17.33 = 86.65, и
 * 0.02 оставались висеть на столе, а 156.67 на двоих давали 156.68 («Алтын
 * Бильярд», 21 дек 2026). Поэтому тыйыны раздаются по чекам: каждый платит
 * разницу между округлёнными суммами «до него» и «вместе с ним», и вместе
 * чеки дают ровно остаток.
 */
function dueFor(share: Pick<Share, 'amount' | 'whole' | 'parts'>, gone: number, heads: number): Money {
  const { whole, parts, amount } = share;
  // Меньше тыйына на человека — делить нечего, как раньше.
  if (!whole || !parts || whole.lt(money(parts).div(100))) return money(amount).mul(heads);
  const upTo = (n: number) => round2(whole.mul(n).div(parts));
  return upTo(gone + heads).sub(upTo(gone));
}

const settledBy = (game: Game, name: string): Money =>
  sum(game.settled.filter((s) => s.name === name).map((s) => s.amount));

/** Записанный отрезок — с точными минутами, а не с округлёнными для отчёта. */
function spanOf(r: {
  tariffId: string | null;
  nameSnapshot: string;
  startedAt: Date;
  endedAt: Date;
  pricePerHour: Prisma.Decimal;
  amount: Prisma.Decimal;
}): TimeSpan {
  return {
    tariffId: r.tariffId,
    name: r.nameSnapshot,
    startedAt: r.startedAt,
    endedAt: r.endedAt,
    minutes: Math.max(0, (r.endedAt.getTime() - r.startedAt.getTime()) / 60_000),
    pricePerHour: r.pricePerHour,
    amount: r.amount,
  };
}

/**
 * Время стола: бильярд и всё, что продаётся часами.
 *
 * Сеанс идёт на боксе, рядом со столом (R9 контракта): интернет в кафе
 * пропадает, а время не должно останавливаться вместе с ним. Касса только
 * показывает счётчик — считает его здесь.
 */
@Injectable()
export class TableTimeService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly orders: OrdersService,
    private readonly tables: TablesService,
    private readonly journal: OrderJournalService,
  ) {}

  // ───────────────────────── тарифы ─────────────────────────

  async tariffs(branchId: string) {
    const rows = await this.prisma.tableTariff.findMany({
      where: { branchId, deletedAt: null },
      orderBy: [{ sortOrder: 'asc' }, { fromMinute: 'asc' }, { name: 'asc' }],
    });
    return rows.map((t) => ({
      id: t.id,
      name: t.name,
      hallId: t.hallId,
      tableId: t.tableId,
      daysMask: t.daysMask,
      fromMinute: t.fromMinute,
      toMinute: t.toMinute,
      pricePerHour: t.pricePerHour.toFixed(2),
      minMinutes: t.minMinutes,
      roundingMinutes: t.roundingMinutes,
      isActive: t.isActive,
      sortOrder: t.sortOrder,
    }));
  }

  /**
   * Продаёт ли этот филиал время столов.
   *
   * Галочку ставит платформа (Tenet), и она же — единственный признак
   * бильярдной: раньше им служило наличие правила цены, то есть настройка,
   * которую кафе заводило себе само. Касса флаг прячет, но прятать мало —
   * без отказа здесь его можно было бы обойти запросом.
   *
   * Выключение не стирает ни правил, ни идущих игр: начатую партию
   * доигрывают и закрывают как обычно, новую начать нельзя.
   */
  private async assertSellsTime(branchId: string) {
    const branch = await this.prisma.branch.findUnique({
      where: { id: branchId },
      select: { sellsTableTime: true },
    });
    if (!branch?.sellsTableTime) {
      httpFail(403, 'Этот филиал время столов не продаёт');
    }
  }

  async createTariff(ctx: RequestContext, dto: CreateTariffDto) {
    await this.assertSellsTime(ctx.branchId);
    await this.assertPlaceOfTariff(ctx.branchId, dto);
    await this.freezeRunning(ctx.branchId);
    const created = await this.prisma.tableTariff.create({
      data: {
        branchId: ctx.branchId,
        name: dto.name.trim(),
        hallId: dto.hallId ?? null,
        tableId: dto.tableId ?? null,
        daysMask: dto.daysMask ?? 127,
        fromMinute: dto.fromMinute ?? 0,
        toMinute: dto.toMinute ?? 1440,
        pricePerHour: money(dto.pricePerHour),
        minMinutes: dto.minMinutes ?? 0,
        roundingMinutes: dto.roundingMinutes ?? 1,
        isActive: dto.isActive ?? true,
        sortOrder: dto.sortOrder ?? 0,
        createdBy: ctx.userId ?? null,
        updatedBy: ctx.userId ?? null,
      },
    });
    return (await this.tariffs(ctx.branchId)).find((t) => t.id === created.id)!;
  }

  async updateTariff(ctx: RequestContext, id: string, dto: UpdateTariffDto) {
    await this.assertSellsTime(ctx.branchId);
    const row = await this.prisma.tableTariff.findFirst({
      where: { id, branchId: ctx.branchId, deletedAt: null },
    });
    if (!row) throw new NotFoundException('Тариф не найден');
    await this.assertPlaceOfTariff(ctx.branchId, dto);
    await this.freezeRunning(ctx.branchId);
    await this.prisma.tableTariff.update({
      where: { id },
      data: {
        ...(dto.name !== undefined ? { name: dto.name.trim() } : {}),
        ...(dto.hallId !== undefined ? { hallId: dto.hallId ?? null } : {}),
        ...(dto.tableId !== undefined ? { tableId: dto.tableId ?? null } : {}),
        ...(dto.daysMask !== undefined ? { daysMask: dto.daysMask } : {}),
        ...(dto.fromMinute !== undefined ? { fromMinute: dto.fromMinute } : {}),
        ...(dto.toMinute !== undefined ? { toMinute: dto.toMinute } : {}),
        ...(dto.pricePerHour !== undefined ? { pricePerHour: money(dto.pricePerHour) } : {}),
        ...(dto.minMinutes !== undefined ? { minMinutes: dto.minMinutes } : {}),
        ...(dto.roundingMinutes !== undefined ? { roundingMinutes: dto.roundingMinutes } : {}),
        ...(dto.isActive !== undefined ? { isActive: dto.isActive } : {}),
        ...(dto.sortOrder !== undefined ? { sortOrder: dto.sortOrder } : {}),
        updatedBy: ctx.userId ?? null,
      },
    });
    return (await this.tariffs(ctx.branchId)).find((t) => t.id === id)!;
  }

  /// Правило убирается мягко: идущие сеансы считаются по снимку в отрезках,
  /// а закрытые счета не должны меняться задним числом.
  async deleteTariff(ctx: RequestContext, id: string) {
    const row = await this.prisma.tableTariff.findFirst({
      where: { id, branchId: ctx.branchId, deletedAt: null },
    });
    if (!row) throw new NotFoundException('Тариф не найден');
    await this.freezeRunning(ctx.branchId);
    await this.prisma.tableTariff.update({
      where: { id },
      data: { deletedAt: tableTimeNow(), updatedBy: ctx.userId ?? null },
    });
    return { ok: true };
  }

  /// Цену меняют, а столы играют: натикавшее дописывается отрезком по старой
  /// цене, и новая действует только с этой минуты.
  private async freezeRunning(branchId: string) {
    const running = await this.prisma.tableSession.findMany({
      where: { branchId, status: 'RUNNING' },
    });
    if (!running.length) return;
    const tariffs = await this.tariffsOf(branchId);
    const tz = await this.timeZone(branchId);
    for (const session of running) {
      const place = await this.placeOf(branchId, session.tableId).catch(() => null);
      if (!place) continue;
      const now = tableTimeNow();
      await this.prisma.$transaction(async (tx) => {
        await this.writeSpans(tx, session, place, tariffs, tz, session.resumedAt, now);
        await tx.tableSession.update({ where: { id: session.id }, data: { resumedAt: now } });
      });
    }
  }

  private async assertPlaceOfTariff(
    branchId: string,
    dto: { hallId?: string | null; tableId?: string | null },
  ) {
    if (dto.hallId && dto.tableId) {
      httpFail(400, 'Правило ставится на зал или на один стол, не на оба сразу');
    }
    if (dto.hallId) {
      const hall = await this.prisma.hall.findFirst({ where: { id: dto.hallId, branchId } });
      if (!hall) httpFail(400, 'Зал не этого филиала');
    }
    if (dto.tableId) {
      const table = await this.prisma.diningTable.findUnique({
        where: { id: dto.tableId },
        include: { hall: true },
      });
      if (!table || table.hall.branchId !== branchId) httpFail(400, 'Стол не этого филиала');
    }
  }

  // ───────────────────────── сеансы ─────────────────────────

  /**
   * Открыть стол: время пошло.
   *
   * Счёт открывается здесь же — время и еда ложатся на один счёт, и стол
   * держит его до оплаты. Бронь по часам стол не отдаёт: забронированный стол
   * чужим не открывается, пока администратор не скажет «всё равно сажаем».
   */
  async start(ctx: RequestContext, dto: StartSessionDto) {
    await this.assertSellsTime(ctx.branchId);
    const place = await this.placeOf(ctx.branchId, dto.tableId);
    const tariffs = await this.tariffsOf(ctx.branchId);
    const tz = await this.timeZone(ctx.branchId);
    const now = tableTimeNow();

    const rule = tariffOrLast(tariffs, now, place, tz);
    if (!rule) {
      // Тариф у стола есть, но не на сейчас — обычная вещь в зале, который
      // работает за полночь: правила заведены с 12:00 до 24:00, и в 00:04
      // стол «перестаёт» продаваться часами. Отказ называет окна, иначе
      // кассир ищет тариф, который никуда не девался.
      const mine = tariffs.filter((t) => fitsPlace(t, place));
      if (mine.length) {
        const windows = [...new Set(mine.map((t) => `${hhmmOf(t.fromMinute)}–${hhmmOf(t.toMinute)}`))];
        httpFail(
          400,
          `Тариф стола «${place.name}» действует ${windows.join(', ')} — сейчас цены часа нет`,
        );
      }
      httpFail(
        400,
        `У стола «${place.name}» нет тарифа времени — сначала заведите цену часа`,
      );
    }

    const open = await this.prisma.tableSession.findFirst({
      where: { tableId: place.tableId, status: { not: 'CLOSED' } },
    });
    if (open) httpFail(409, `Стол «${place.name}» уже играет`);

    // Бронь держит стол. Отказ по умолчанию: стол за два часа до брони
    // принадлежит тем, кто его забронировал.
    const hold = await this.tables.bookingHold(place.tableId);
    if (hold && !dto.reservationId && dto.overrideBookingHold !== true) {
      httpFail(
        409,
        `Стол «${place.name}» забронирован на ${this.hhmm(hold.reservedFor, tz)} — ${hold.customerName}`,
      );
    }

    // Стоп — значит доиграли и платят (Расул, 15 дек 2026). Перерыв у игры
    // свой — пауза, а счёт стола живёт, пока по нему не заплатили: не
    // останови мы здесь новую игру, следующая компания села бы в чужой счёт
    // и три игры слиплись бы в 180 манат, за которые никто не отвечает.
    // Новая компания получает свой счёт рядом (`newBill`), а игра гостей,
    // которые едят за другим столом, идёт на их счёт (`orderId`).
    let bill: { id: string };
    if (dto.orderId) {
      bill = await this.liveBill(ctx.branchId, dto.orderId);
    } else {
      const unpaid = dto.newBill ? null : await this.billOfLastGame(place.tableId);
      if (unpaid) {
        httpFail(
          409,
          `Счёт №${publicOrderNumber(unpaid.orderNumber)} за прошлую игру не оплачен — закройте его или начните игру новым счётом`,
        );
      }
      bill = await this.orders.openTableBill(ctx, place.tableId, dto.newBill === true);
    }
    // Игру могли запустить позже, чем она началась: кассир дошёл до кассы
    // через двадцать минут после того, как компания разбила пирамиду. Тогда
    // отсчёт начинается задним числом, и первые минуты считаются по тарифу
    // тех часов, а не этого: разбивку делает splitSpans по окнам тарифов.
    const startedAt = dto.startedMinutesAgo
      ? new Date(now.getTime() - dto.startedMinutesAgo * 60_000)
      : now;

    const session = await this.prisma.tableSession.create({
      data: {
        branchId: ctx.branchId,
        tableId: place.tableId,
        orderId: bill.id,
        reservationId: dto.reservationId ?? null,
        status: 'RUNNING',
        startedAt,
        resumedAt: startedAt,
        prepaidMinutes: dto.prepaidMinutes ?? null,
        guestsCount: dto.guestsCount ?? null,
        openedBy: ctx.userId ?? null,
        note: dto.note?.trim() || null,
      },
    });

    await this.tables.markOccupied(place.tableId);
    await this.journal.recordAfter(ctx, {
      action: 'table_time.started',
      order: { id: bill.id },
      details: {
        table: place.name,
        tariff: rule!.name,
        pricePerHour: money(rule!.pricePerHour).toFixed(2),
        prepaidMinutes: dto.prepaidMinutes ?? null,
        // Минуты задним числом видны в журнале: по деньгам это то же, что
        // ручная надбавка к счёту, и спросить за них можно только так.
        startedMinutesAgo: dto.startedMinutesAgo ?? null,
      },
    });
    return this.view(session, { tariffs, tz, place });
  }

  /// Время встало: погас свет, сломался кий. Право своё — по деньгам это та
  /// же ручная скидка, и каждая пауза видна в журнале.
  async pause(ctx: RequestContext, id: string, dto: PauseSessionDto = {}) {
    const session = await this.owned(ctx.branchId, id);
    if (session.status !== 'RUNNING') httpFail(400, 'Сеанс и так не идёт');
    const now = tableTimeNow();

    const place = await this.placeOf(ctx.branchId, session.tableId);
    const tariffs = await this.tariffsOf(ctx.branchId);
    const tz = await this.timeZone(ctx.branchId);

    await this.prisma.$transaction(async (tx) => {
      await this.writeSpans(tx, session, place, tariffs, tz, session.resumedAt, now);
      await tx.tableSession.update({
        where: { id: session.id },
        data: { status: 'PAUSED', pausedAt: now },
      });
    });

    await this.journal.recordAfter(ctx, {
      action: 'table_time.paused',
      order: session.orderId ? { id: session.orderId } : null,
      details: { table: place.name, reason: dto.reason?.trim() || null },
    });
    return this.view(await this.owned(ctx.branchId, id), { tariffs, tz, place });
  }

  async resume(ctx: RequestContext, id: string) {
    const session = await this.owned(ctx.branchId, id);
    if (session.status !== 'PAUSED') httpFail(400, 'Сеанс не на паузе');
    const now = tableTimeNow();
    const pausedFor = session.pausedAt
      ? Math.max(0, Math.round((now.getTime() - session.pausedAt.getTime()) / 1000))
      : 0;

    await this.prisma.tableSession.update({
      where: { id: session.id },
      data: {
        status: 'RUNNING',
        pausedAt: null,
        resumedAt: now,
        pausedSeconds: session.pausedSeconds + pausedFor,
      },
    });

    const place = await this.placeOf(ctx.branchId, session.tableId);
    await this.journal.recordAfter(ctx, {
      action: 'table_time.resumed',
      order: session.orderId ? { id: session.orderId } : null,
      details: { table: place.name, pausedMinutes: Math.round(pausedFor / 60) },
    });
    return this.view(await this.owned(ctx.branchId, id), {});
  }

  /// «Дай ещё час»: предел оплаченного времени сдвигается.
  async extend(ctx: RequestContext, id: string, dto: ExtendSessionDto) {
    const session = await this.owned(ctx.branchId, id);
    if (session.status === 'CLOSED') httpFail(400, 'Сеанс закрыт');
    const prepaid = (session.prepaidMinutes ?? 0) + dto.minutes;
    await this.prisma.tableSession.update({
      where: { id: session.id },
      data: { prepaidMinutes: prepaid },
    });
    const place = await this.placeOf(ctx.branchId, session.tableId);
    await this.journal.recordAfter(ctx, {
      action: 'table_time.extended',
      order: session.orderId ? { id: session.orderId } : null,
      details: { table: place.name, added: dto.minutes, prepaidMinutes: prepaid },
    });
    return this.view(await this.owned(ctx.branchId, id), {});
  }

  /**
   * Перенести игру на другой стол: сломался кий, погас свет.
   *
   * Старый сеанс закрывается без денег, новый помнит его и забирает время
   * себе. Так минуты остаются за тем столом, на котором их сыграли (отчёт по
   * столам честен), а в счёт гостю уходит одна строка за всю игру — и
   * минималка не берётся дважды.
   */
  async move(ctx: RequestContext, id: string, dto: MoveSessionDto) {
    const session = await this.owned(ctx.branchId, id);
    if (session.status === 'CLOSED') httpFail(400, 'Сеанс закрыт');
    const from = await this.placeOf(ctx.branchId, session.tableId);
    const to = await this.placeOf(ctx.branchId, dto.tableId);
    if (to.tableId === from.tableId) httpFail(400, 'Это тот же стол');

    const busy = await this.prisma.tableSession.findFirst({
      where: { tableId: to.tableId, status: { not: 'CLOSED' } },
    });
    if (busy) httpFail(409, `Стол «${to.name}» уже играет`);

    const tariffs = await this.tariffsOf(ctx.branchId);
    const tz = await this.timeZone(ctx.branchId);
    const now = tableTimeNow();
    // Перенесли на паузе — сама пауза тоже не игра.
    const pausedNow =
      session.status === 'PAUSED' && session.pausedAt
        ? Math.max(0, Math.round((now.getTime() - session.pausedAt.getTime()) / 1000))
        : 0;

    const moved = await this.prisma.$transaction(async (tx) => {
      if (session.status === 'RUNNING') {
        await this.writeSpans(tx, session, from, tariffs, tz, session.resumedAt, now);
      }
      await tx.tableSession.update({
        where: { id: session.id },
        data: { status: 'CLOSED', endedAt: now, pausedAt: null, closedBy: ctx.userId ?? null },
      });
      return tx.tableSession.create({
        data: {
          branchId: ctx.branchId,
          tableId: to.tableId,
          orderId: session.orderId,
          reservationId: session.reservationId,
          movedFromSessionId: session.id,
          status: 'RUNNING',
          startedAt: now,
          resumedAt: now,
          pausedSeconds: session.pausedSeconds + pausedNow,
          prepaidMinutes: session.prepaidMinutes,
          guestsCount: session.guestsCount,
          openedBy: ctx.userId ?? null,
          note: session.note,
        },
      });
    });

    // Счёт едет за игрой, если он стоял на этом же бильярдном столе. Счёт
    // стола, где едят, остаётся на месте.
    const bill = session.orderId
      ? await this.prisma.order.findUnique({
          where: { id: session.orderId },
          select: { id: true, tableId: true, orderStatus: true },
        })
      : null;
    if (bill && bill.tableId === from.tableId && !DEAD.includes(bill.orderStatus)) {
      await this.orders.moveToTable(ctx, bill.id, {
        tableId: to.tableId,
        overrideBookingHold: true,
      });
    }
    // Стол, с которого ушли, свободен только если на нём нет счёта.
    await this.tables.markOccupied(to.tableId);
    await this.tables.releaseIfNoActiveOrders(from.tableId);
    await this.journal.recordAfter(ctx, {
      action: 'table_time.moved',
      order: session.orderId ? { id: session.orderId } : null,
      details: { from: from.name, to: to.name, reason: dto.reason?.trim() || null },
    });
    return this.view(moved, { tariffs, tz, place: to });
  }

  /**
   * Время кончилось: посчитать и положить в счёт.
   *
   * Минималка и шаг округления берутся у правила, которое действовало в
   * минуту открытия: гость сел на известных ему условиях. Если игру
   * переносили, считается вся цепочка разом — одной строкой в счёте.
   */
  /** Неоплаченный счёт прошлой игры этого стола, если он есть. */
  private async billOfLastGame(tableId: string) {
    const played = await this.prisma.tableSession.findFirst({
      where: { tableId, status: 'CLOSED', orderId: { not: null } },
      orderBy: { endedAt: 'desc' },
      select: { orderId: true },
    });
    if (!played?.orderId) return null;
    const order = await this.prisma.order.findUnique({
      where: { id: played.orderId },
      select: { orderNumber: true, orderStatus: true, tableId: true },
    });
    // Счёт другого стола (играли на него или уехал с игрой) этот не держит.
    if (!order || order.tableId !== tableId) return null;
    if (order.orderStatus === 'CLOSED' || order.orderStatus === 'CANCELLED') return null;
    return order;
  }

  async stop(ctx: RequestContext, id: string) {
    let session = await this.owned(ctx.branchId, id);
    if (session.status === 'CLOSED') httpFail(400, 'Сеанс уже закрыт');

    const place = await this.placeOf(ctx.branchId, session.tableId);
    const tariffs = await this.tariffsOf(ctx.branchId);
    const tz = await this.timeZone(ctx.branchId);
    const now = tableTimeNow();

    // Счёт закрыли в обход бокса (облако, старая касса) — время ложится в
    // новый, а не пропадает.
    if (session.orderId) {
      const order = await this.prisma.order.findUnique({
        where: { id: session.orderId },
        select: { orderStatus: true },
      });
      if (!order || DEAD.includes(order.orderStatus)) {
        const bill = await this.orders.openTableBill(ctx, place.tableId, true);
        await this.prisma.tableSession.updateMany({
          where: { id: { in: (await this.chainOf(session)).map((s) => s.id) } },
          data: { orderId: bill.id },
        });
        session = await this.owned(ctx.branchId, id);
      }
    }

    const chain = await this.chainOf(session);
    const rule = await this.ruleOf(chain, tariffs, tz);

    const { closed, bill } = await this.prisma.$transaction(async (tx) => {
      if (session.status === 'RUNNING') {
        await this.writeSpans(tx, session, place, tariffs, tz, session.resumedAt, now);
      }
      const rows = await tx.tableSessionSpan.findMany({
        where: { sessionId: { in: chain.map((s) => s.id) } },
        orderBy: { startedAt: 'asc' },
      });
      const bill = billSession({
        spans: withoutCrumbs(rows.map(spanOf)),
        minMinutes: rule?.minMinutes ?? 0,
        roundingMinutes: rule?.roundingMinutes ?? 1,
      });

      // Минуты и сумма в строках — то, что оплачено: последняя строка
      // носит добавку округления. Времена в ней остаются честными, а всю
      // игру объясняет minutes_billed сеанса.
      for (const [i, row] of rows.entries()) {
        const priced = bill.spans[i];
        if (!priced) continue;
        await tx.tableSessionSpan.update({
          where: { id: row.id },
          data: { minutes: priced.minutes, amount: priced.amount, nameSnapshot: priced.name },
        });
      }

      const closed = await tx.tableSession.update({
        where: { id: session.id },
        data: {
          status: 'CLOSED',
          endedAt: now,
          pausedAt: null,
          minutesBilled: bill.minutesBilled,
          amount: bill.amount,
          closedBy: ctx.userId ?? null,
        },
      });
      return { closed, bill };
    });

    const chainNames = [...new Set(await this.namesOf(chain))].join(' → ');
    if (closed.orderId) {
      if (closed.amount.gt(0)) {
        await this.writeGame(ctx, closed);
        // Рассчитались все ещё до «Стоп» — платить в главном счёте некому.
        await this.orders.closeIfGuestsSettled(ctx, closed.orderId);
      } else await this.dropEmptyBill(ctx, closed.orderId, 'Игра без времени');
    }
    // Играли на чужой счёт — своего у стола нет, и он свободен сразу.
    await this.tables.releaseIfNoActiveOrders(closed.tableId);

    await this.journal.recordAfter(ctx, {
      action: 'table_time.stopped',
      order: closed.orderId ? { id: closed.orderId } : null,
      amount: closed.amount,
      details: { table: chainNames, minutes: bill.minutesBilled, tariff: rule?.name ?? null },
    });
    return this.view(closed, { tariffs, tz, place });
  }

  // ───────────────────────── счёт игры ─────────────────────────

  /**
   * Перенести игру на другой счёт: гости сели есть за соседний стол (или
   * наоборот, захотели платить за бильярд отдельно — `orderId: null`).
   *
   * Переносится только время. Блюда, заказанные прямо у бильярдного стола,
   * остаются в его счёте; пустой счёт отменяется сам.
   */
  async setBill(ctx: RequestContext, id: string, orderId: string | null) {
    const session = await this.owned(ctx.branchId, id);
    const place = await this.placeOf(ctx.branchId, session.tableId);
    const tail = await this.tailOf(session);
    const oldId = tail.orderId;
    if (oldId) {
      const old = await this.prisma.order.findUnique({
        where: { id: oldId },
        select: { orderStatus: true },
      });
      if (tail.status === 'CLOSED' && old && DEAD.includes(old.orderStatus)) {
        httpFail(400, 'Счёт этой игры уже закрыт');
      }
    }
    const target = orderId
      ? await this.liveBill(ctx.branchId, orderId)
      : await this.orders.openTableBill(ctx, place.tableId, true);
    if (target.id === oldId) return this.ofOrder(ctx, target.id);

    const chain = await this.chainOf(tail);
    const ids = chain.map((s) => s.id);
    await this.prisma.tableSession.updateMany({
      where: { id: { in: ids } },
      data: { orderId: target.id },
    });
    if (tail.status === 'CLOSED') {
      if (oldId) await this.orders.putTimeLines(ctx, oldId, ids, []);
      await this.writeGame(ctx, await this.owned(ctx.branchId, tail.id));
    }
    if (oldId) await this.dropEmptyBill(ctx, oldId, 'Игра перенесена на другой счёт');
    if (tail.status !== 'CLOSED') await this.tables.markOccupied(place.tableId);
    else await this.tables.releaseIfNoActiveOrders(place.tableId);

    await this.journal.recordAfter(ctx, {
      action: 'table_time.rebilled',
      order: { id: target.id },
      details: { table: place.name, fromOrderId: oldId },
    });
    return this.ofOrder(ctx, target.id);
  }

  /// Партия кончилась: всё время с прошлой отметки — на того, кто проиграл.
  /// Часы идут дальше.
  async round(ctx: RequestContext, id: string, names: string[]) {
    const session = await this.owned(ctx.branchId, id);
    if (session.status === 'CLOSED') httpFail(400, 'Сеанс закрыт');
    const payers = [...new Set(names.map((n) => n.trim()).filter(Boolean))];
    if (!payers.length) httpFail(400, 'Кто платит за партию?');
    if (payers.join(', ').length > 80) httpFail(400, 'Слишком длинные имена — сократите');

    const place = await this.placeOf(ctx.branchId, session.tableId);
    const tariffs = await this.tariffsOf(ctx.branchId);
    const tz = await this.timeZone(ctx.branchId);
    const chain = (await this.chainOf(session)).map((s) => s.id);
    const now = tableTimeNow();

    await this.prisma.$transaction(async (tx) => {
      if (session.status === 'RUNNING') {
        await this.writeSpans(tx, session, place, tariffs, tz, session.resumedAt, now);
        await tx.tableSession.update({ where: { id: session.id }, data: { resumedAt: now } });
      }
      const spans = await tx.tableSessionSpan.findMany({ where: { sessionId: { in: chain } } });
      const open = spans.filter((s) => !roundOf(s.nameSnapshot));
      if (!open.length) httpFail(400, 'С прошлой партии время ещё не шло');
      // Два нажатия подряд: отрезок с прошлой отметки есть, а времени в нём
      // нет. Такие «Партия 1 · 0 мин · 0.00 m» засоряли список партий и чек
      // (Расул, 16 дек 2026, со скриншота теста). Партия — это сыгранное
      // время, а не нажатие кнопки.
      if (!open.some((s) => s.minutes > 0)) {
        httpFail(400, 'С прошлой партии время ещё не шло');
      }
      const no = Math.max(0, ...spans.map((s) => roundOf(s.nameSnapshot)?.no ?? 0)) + 1;
      for (const s of open) {
        await tx.tableSessionSpan.update({
          where: { id: s.id },
          data: { nameSnapshot: withRound(s.nameSnapshot, no, payers) },
        });
      }
    });
    await this.journal.recordAfter(ctx, {
      action: 'table_time.round',
      order: session.orderId ? { id: session.orderId } : null,
      details: { table: place.name, payers: payers.join(', ') },
    });
    return this.ofSession(ctx, session);
  }

  async undoRound(ctx: RequestContext, id: string) {
    const session = await this.owned(ctx.branchId, id);
    if (session.status === 'CLOSED') httpFail(400, 'Сеанс закрыт');
    const chain = (await this.chainOf(session)).map((s) => s.id);
    const spans = await this.prisma.tableSessionSpan.findMany({
      where: { sessionId: { in: chain } },
    });
    const last = Math.max(0, ...spans.map((s) => roundOf(s.nameSnapshot)?.no ?? 0));
    if (!last) httpFail(400, 'Партий ещё не отмечали');
    const undone = spans.filter((s) => roundOf(s.nameSnapshot)?.no === last);
    await this.prisma.$transaction(
      undone.map((s) =>
        this.prisma.tableSessionSpan.update({
          where: { id: s.id },
          data: { nameSnapshot: roundOf(s.nameSnapshot)!.tariff },
        }),
      ),
    );
    await this.journal.recordAfter(ctx, {
      action: 'table_time.round_undone',
      order: session.orderId ? { id: session.orderId } : null,
      details: { payers: roundOf(undone[0].nameSnapshot)!.payers.join(', ') },
    });
    return this.ofSession(ctx, session);
  }

  /** Игры счёта: сколько натикало, по партиям, кто уже рассчитался. */
  async ofOrder(ctx: RequestContext, orderId: string) {
    const order = await this.prisma.order.findFirst({
      where: { id: orderId, branchId: ctx.branchId },
      select: { id: true },
    });
    if (!order) throw new NotFoundException('Счёт не найден');
    return this.gamesView(orderId, await this.gamesOf(orderId));
  }

  async settlePreview(ctx: RequestContext, orderId: string, dto: SettleDto) {
    await this.liveBill(ctx.branchId, orderId);
    const { games, shares } = await this.sharesOf(orderId, dto);
    const total = sum(games.map((g) => g.bill.amount));
    const settled = sum(games.map((g) => g.settledTotal));
    const leaving = leavingOf(dto);
    const each = sum(shares.map((s) => money(s.amount)));
    return {
      timeTotal: total.toFixed(2),
      settledTotal: settled.toFixed(2),
      remaining: sum(games.map((g) => g.remaining)).toFixed(2),
      // `share` — сколько уходящие платят вместе: столько же, сколько
      // раньше, когда уходил ровно один.
      share: sum(shares.map((s) => dueFor(s, 0, leaving))).toFixed(2),
      each: each.toFixed(2),
      leaving,
      bills: billsOf(dto),
    };
  }

  /**
   * Кто-то уходит раньше, остальные играют дальше.
   *
   * Уходящий получает свой счёт: доля натикавшего и его блюда. Часы не
   * останавливаются; на стопе главный счёт покажет всё время целиком и
   * отдельной строкой вычтет то, за что гость рассчитался. Так обе бумаги
   * читаются без объяснений, а вместе дают ровно стоимость игры.
   *
   * Уходят часто не по одному. Доли всех уходящих считаются здесь от одной
   * отсечки времени — ушедшие вместе платят поровну, чего не было, пока
   * кассир звал этот расчёт по разу на человека и часы успевали натикать
   * между чеками. `bills` говорит, сколько бумаг напечатать: один общий чек
   * на всех или по чеку каждому.
   */
  async settle(ctx: RequestContext, orderId: string, dto: SettleDto) {
    await this.liveBill(ctx.branchId, orderId);
    const { games, shares } = await this.sharesOf(orderId, dto);
    const lines = dto.lines ?? [];
    if (!shares.length && !lines.length) httpFail(400, 'Рассчитывать пока нечего');

    const leaving = leavingOf(dto);
    const bills = billsOf(dto);
    if (bills > leaving) httpFail(400, 'Чеков больше, чем уходящих');

    const before = new Set(games.flatMap((g) => g.settled.map((s) => s.orderId))).size;
    const split: Awaited<ReturnType<OrdersService['splitOrder']>>['split'][] = [];
    let gone = 0;
    for (let no = 0; no < bills; no++) {
      // Доли раздаются по чекам поровну; когда не делится, первые чеки
      // берут по человеку больше.
      const heads = Math.floor(leaving / bills) + (no < leaving % bills ? 1 : 0);
      const time = shares.map(({ sessionId, name, ...s }) => ({
        sessionId,
        name,
        amount: dueFor(s, gone, heads),
      }));
      gone += heads;
      const name = (
        dto.name?.trim() ||
        dto.payer?.trim() ||
        `Гость ${before + no + 1}`
      ).slice(0, 50);
      // Блюда идут на первый чек: делить их по уходящим здесь нечем, а
      // счёт за время обычно и выписывают без них.
      const only = no === 0 ? lines : [];
      const made = await this.orders.splitOrder(ctx, orderId, { lines: only }, { name, time });
      split.push(made.split);
      await this.journal.recordAfter(ctx, {
        action: 'table_time.guest_settled',
        order: { id: made.split.id, orderNumber: made.split.orderNumber },
        amount: made.split.total,
        details: {
          guest: name,
          parts: dto.parts ?? null,
          heads,
          fromOrderId: orderId,
        },
      });
    }
    for (const g of games) {
      if (g.tail.status === 'CLOSED') await this.writeGame(ctx, g.tail);
    }
    const guests = await Promise.all(split.map((s) => this.orders.getOrder(ctx, s.id)));
    return {
      source: await this.orders.getOrder(ctx, orderId),
      // `guest` — первый из них: касса, не знающая о нескольких чеках, ждёт
      // именно его и открывает на оплату.
      guest: guests[0],
      guests,
    };
  }

  /**
   * Доля уходящих в каждой игре счёта — на одного человека.
   *
   * Уходить могут сразу несколько: считаем их доли от одной отсечки времени,
   * иначе второй платит больше первого просто потому, что кассир печатал
   * первый чек, а часы шли (Расул, 21 дек 2026). Сколько из этих долей
   * сложить в один чек, решает `settle`.
   */
  private async sharesOf(orderId: string, dto: SettleDto) {
    const payer = dto.payer?.trim();
    if (!!dto.parts === !!payer) {
      httpFail(400, 'Укажите, на сколько человек делим время, или кто из игроков уходит');
    }
    const leaving = leavingOf(dto);
    if (dto.parts && leaving > dto.parts) {
      httpFail(400, 'Уходит больше людей, чем играет');
    }
    if (payer && leaving > 1) {
      httpFail(400, 'По партиям рассчитывается один игрок');
    }
    const games = await this.gamesOf(orderId);
    const shares: Share[] = [];
    // Уходят все — делить надо без остатка (см. dueFor).
    const everyone = !!dto.parts && leaving === dto.parts;
    for (const g of games) {
      const howLong = humanMinutes(g.bill.minutesBilled);
      if (payer) {
        const mine = payerTotals(roundsOf(g.bill.spans)).find((p) => p.name === payer);
        if (!mine) continue;
        const due = atLeastZero(mine.amount.sub(settledBy(g, payer)));
        const amount = due.gt(g.remaining) ? g.remaining : due;
        if (amount.lte(0)) continue;
        shares.push({
          sessionId: g.tail.id,
          name: `Время · ${g.tableNames} · ${payer} · ${humanMinutes(mine.minutes)}`,
          amount,
        });
        continue;
      }
      const amount = round2(g.remaining.div(dto.parts!));
      if (amount.lte(0)) continue;
      shares.push({
        sessionId: g.tail.id,
        name: `Время · ${g.tableNames} · ${howLong} · доля 1/${dto.parts}`,
        amount,
        ...(everyone ? { whole: g.remaining, parts: dto.parts } : {}),
      });
    }
    return { games, shares };
  }

  /**
   * Положить закрытую игру в её счёт — заново, целиком.
   *
   * Без партий это одна строка за всю игру, с партиями — по строке на
   * игрока. Дальше «минус» за каждого, кто рассчитался раньше.
   */
  private async writeGame(ctx: RequestContext, tail: SessionRow) {
    if (!tail.orderId) return;
    const game = await this.gameOf(tail);
    const { bill, tableNames } = game;
    const payers = payerTotals(roundsOf(bill.spans));
    const lines: TimeLine[] = [];
    if (payers.some((p) => p.name !== null)) {
      for (const p of payers) {
        if (p.amount.lte(0)) continue;
        lines.push({
          sessionId: tail.id,
          name: `Время · ${tableNames} · ${p.name ?? 'общее'} · ${humanMinutes(p.minutes)}`,
          amount: p.amount,
        });
      }
    } else if (bill.amount.gt(0)) {
      // Сколько играли и сколько насчитали — обе цифры в строке счёта.
      // Гость, отыгравший пять минут и платящий за полчаса, спрашивает об
      // этом первым, а «Время · 30 мин» на вопрос не отвечает.
      const { minutesPlayed: played, minutesBilled: minutes } = bill;
      lines.push({
        sessionId: tail.id,
        name: `Время · ${tableNames} · ${
          played > 0 && played !== minutes
            ? `${humanMinutes(played)} · к оплате ${humanMinutes(minutes)}`
            : humanMinutes(minutes)
        }`,
        amount: bill.amount,
      });
    }
    for (const s of game.settled) {
      lines.push({
        sessionId: tail.id,
        name: `${s.name} рассчитался ${guestBillTail(s.orderNumber)}`,
        amount: s.amount,
        discount: true,
      });
    }
    await this.orders.putTimeLines(ctx, tail.orderId, game.chain.map((s) => s.id), lines);
  }

  private async gamesOf(orderId: string): Promise<Game[]> {
    const rows = await this.prisma.tableSession.findMany({
      where: { orderId },
      orderBy: { startedAt: 'asc' },
    });
    // Перенесённая игра — одна: её представляет последний стол.
    const moved = new Set(rows.map((r) => r.movedFromSessionId).filter(Boolean));
    return Promise.all(rows.filter((r) => !moved.has(r.id)).map((r) => this.gameOf(r)));
  }

  private async gameOf(tail: SessionRow): Promise<Game> {
    const chain = await this.chainOf(tail);
    const ids = chain.map((s) => s.id);
    const stored = await this.prisma.tableSessionSpan.findMany({
      where: { sessionId: { in: ids } },
      orderBy: { startedAt: 'asc' },
    });
    const spans = stored.map(spanOf);
    let bill: Bill;
    if (tail.status === 'CLOSED') {
      // Посчитано на стопе — тем, что записано, и отвечаем.
      const billed = stored.map((r, i) => ({ ...spans[i], minutes: r.minutes, amount: money(r.amount) }));
      const played = spans.reduce((n, s) => n + s.minutes, 0);
      bill = {
        spans: billed,
        minutesPlayed: Math.ceil(played - 1e-9),
        minutesBilled: tail.minutesBilled ?? billed.reduce((n, s) => n + s.minutes, 0),
        amount: money(tail.amount),
      };
    } else {
      const tariffs = await this.tariffsOf(tail.branchId);
      const tz = await this.timeZone(tail.branchId);
      if (tail.status === 'RUNNING') {
        const place = await this.placeOf(tail.branchId, tail.tableId);
        spans.push(
          ...splitSpans({ tariffs, place, timeZone: tz, from: tail.resumedAt, to: tableTimeNow() }),
        );
      }
      const rule = await this.ruleOf(chain, tariffs, tz);
      bill = billSession({
        spans: withoutCrumbs(spans),
        minMinutes: rule?.minMinutes ?? 0,
        roundingMinutes: rule?.roundingMinutes ?? 1,
      });
    }

    const paidApart = await this.prisma.orderServiceCharge.findMany({
      where: {
        tableSessionId: { in: ids },
        direction: 'CHARGE',
        order: { orderStatus: { not: 'CANCELLED' } },
        ...(tail.orderId ? { orderId: { not: tail.orderId } } : {}),
      },
      include: {
        order: { select: { id: true, orderNumber: true, customerName: true, orderStatus: true } },
      },
      orderBy: { createdAt: 'asc' },
    });
    const settled = paidApart.map((c) => ({
      orderId: c.order.id,
      orderNumber: c.order.orderNumber,
      name: c.order.customerName ?? 'Гость',
      amount: money(c.amount),
      paid: c.order.orderStatus === 'CLOSED',
    }));
    const settledTotal = sum(settled.map((s) => s.amount));
    return {
      tail,
      chain,
      tableNames: [...new Set(await this.namesOf(chain))].join(' → '),
      bill,
      settled,
      settledTotal,
      remaining: atLeastZero(bill.amount.sub(settledTotal)),
    };
  }

  private gamesView(orderId: string, games: Game[]) {
    const settled = new Map<string, Settled>();
    for (const s of games.flatMap((g) => g.settled)) {
      const row = settled.get(s.orderId);
      settled.set(s.orderId, row ? { ...row, amount: round2(row.amount.add(s.amount)) } : s);
    }
    return {
      orderId,
      running: games.some((g) => g.tail.status !== 'CLOSED'),
      games: games.map((g) => {
        const rounds = roundsOf(g.bill.spans);
        const seconds = g.bill.spans.reduce(
          (n, s) => n + (s.endedAt.getTime() - s.startedAt.getTime()) / 1000,
          0,
        );
        return {
          id: g.tail.id,
          tableId: g.tail.tableId,
          tableName: g.tableNames,
          status: g.tail.status,
          startedAt: g.chain[0].startedAt.toISOString(),
          endedAt: g.tail.endedAt?.toISOString() ?? null,
          resumedAt: g.tail.resumedAt.toISOString(),
          minutes: Math.floor(seconds / 60),
          seconds: Math.floor(seconds),
          amount: g.bill.amount.toFixed(2),
          minutesBilled: g.bill.minutesBilled,
          rounds: rounds
            .filter((r) => r.minutes > 0 || r.no !== null)
            .map((r) => ({
              name: r.payers.length ? r.payers.join(', ') : null,
              payers: r.payers,
              startedAt: r.startedAt.toISOString(),
              endedAt: r.endedAt.toISOString(),
              minutes: r.minutes,
              amount: r.amount.toFixed(2),
            })),
          payers: payerTotals(rounds).map((p) => {
            const paid = p.name ? settledBy(g, p.name) : ZERO;
            return {
              name: p.name,
              minutes: p.minutes,
              amount: p.amount.toFixed(2),
              settled: paid.toFixed(2),
              due: atLeastZero(p.amount.sub(paid)).toFixed(2),
            };
          }),
        };
      }),
      settled: [...settled.values()].map((s) => ({
        ...s,
        orderNumber: publicOrderNumber(s.orderNumber),
        amount: s.amount.toFixed(2),
      })),
      timeTotal: sum(games.map((g) => g.bill.amount)).toFixed(2),
      settledTotal: sum(games.map((g) => g.settledTotal)).toFixed(2),
      timeDue: sum(games.map((g) => g.remaining)).toFixed(2),
      // Сколько человек село играть — его спрашивают на старте игры. Касса
      // вычитает отсюда уже рассчитавшихся и сама знает, на сколько делить
      // время дальше, чтобы кассир не держал это в голове.
      guests: games.reduce<number | null>(
        (most, g) => (g.tail.guestsCount && g.tail.guestsCount > (most ?? 0) ? g.tail.guestsCount : most),
        null,
      ),
    };
  }

  private async ofSession(ctx: RequestContext, session: SessionRow) {
    if (session.orderId) return this.ofOrder(ctx, session.orderId);
    return this.gamesView('', [await this.gameOf(await this.owned(ctx.branchId, session.id))]);
  }

  /** Счёт, на который ещё можно записать время. */
  private async liveBill(branchId: string, orderId: string): Promise<{ id: string }> {
    const order = await this.prisma.order.findFirst({
      where: { id: orderId, branchId },
      select: { id: true, orderStatus: true, orderType: true },
    });
    if (!order) throw new NotFoundException('Счёт не найден');
    if (DEAD.includes(order.orderStatus)) httpFail(400, 'Этот счёт уже закрыт');
    if (order.orderType !== 'DINE_IN') httpFail(400, 'Игру записывают на счёт стола');
    return { id: order.id };
  }

  /// Счёт, который открыли только ради игры, а она ушла: ни блюд, ни времени,
  /// ни денег. Оставь его — и стол числился бы занятым, а закрыть нечего.
  private async dropEmptyBill(ctx: RequestContext, orderId: string, reason: string) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: {
        items: { select: { id: true } },
        serviceCharges: { select: { tableSessionId: true } },
      },
    });
    if (!order || DEAD.includes(order.orderStatus)) return;
    if (order.items.length || order.amountPaid.gt(0) || order.bookingFee.gt(0)) return;
    if (order.serviceCharges.some((c) => c.tableSessionId)) return;
    if (await this.prisma.tableSession.count({ where: { orderId, status: { not: 'CLOSED' } } })) return;
    await this.orders.cancelOrder(ctx, orderId, { reason }, { internal: true });
  }

  /** Условия игры — по минуте, в которую она началась. */
  private async ruleOf(chain: SessionRow[], tariffs: readonly TimeTariff[], tz: string) {
    const first = chain[0];
    const place = await this.placeOf(first.branchId, first.tableId);
    return tariffOrLast(tariffs, first.startedAt, place, tz);
  }

  /** Последний стол игры: на него смотрят счёт и часы. */
  private async tailOf(session: SessionRow): Promise<SessionRow> {
    let tail = session;
    for (let guard = 0; guard < 20; guard++) {
      const next = await this.prisma.tableSession.findFirst({
        where: { movedFromSessionId: tail.id },
      });
      if (!next) break;
      tail = next;
    }
    return tail;
  }

  /**
   * Живая доска: что сейчас на столах.
   *
   * Отдаёт и столы без сеанса — у кассы это сетка зала, и пустой стол в ней
   * такой же житель, как играющий. Столы, у которых нет тарифа, попадают
   * сюда без счётчика: в них ничего не продаётся часами.
   */
  /**
   * Идущие сеансы по столам — чтобы часы тикали и на плане зала.
   *
   * План зала («Заказы») открывают чаще всего: администратор видит столы, а
   * время стола до сих пор было видно только в своей вкладке. Поэтому
   * счётчик отдаётся вместе со столами, а не вторым запросом.
   *
   * Кафе без бильярда платит за это один запрос: сеансов нет — карта пустая,
   * и дальше ничего не считается. В бильярдной запросов столько, сколько
   * идёт игр: считать отрезки сеанса иначе, чем это делает `liveOf`, значит
   * держать вторую копию той же арифметики.
   */
  /**
   * Цена часа каждого стола — чтобы игру можно было начать с плана зала.
   *
   * Счётчик (`timersByTable`) есть только у стола, где игра уже идёт. А
   * начинают её со свободного стола, и чтобы предложить «Старт», план зала
   * должен знать, что этот стол вообще продаётся часами и почём. Без этого
   * администратор бильярдной шёл за стартом в отдельную вкладку — ровно ту,
   * которую мы убираем.
   *
   * Цена берётся на сейчас: вечернее правило дороже дневного, и в семь часов
   * карточка должна показывать вечернюю цену. Кафе без тарифов платит за это
   * один запрос и уходит с пустой картой.
   */
  async priceByTable(branchId: string): Promise<Map<string, TablePrice>> {
    const out = new Map<string, TablePrice>();
    // Выключили время столов — план зала забывает про часы в тот же миг,
    // даже если правила цены у филиала остались с прежних времён.
    const branch = await this.prisma.branch.findUnique({
      where: { id: branchId },
      select: { sellsTableTime: true },
    });
    if (!branch?.sellsTableTime) return out;
    const tariffs = await this.tariffsOf(branchId);
    if (!tariffs.length) return out;

    const tz = await this.timeZone(branchId);
    const now = tableTimeNow();
    const tables = await this.prisma.diningTable.findMany({
      where: { hall: { branchId } },
      select: { id: true, hallId: true, timeOnly: true },
    });
    const marked = new Set(
      tables.filter((t) => t.timeOnly).map((t) => t.hallId),
    );
    for (const table of tables) {
      const place: TablePlace = {
        tableId: table.id,
        hallId: table.hallId,
        timeOnly: table.timeOnly,
        hallHasTimeOnly: marked.has(table.hallId),
      };
      const rule = tariffOrLast(tariffs, now, place, tz);
      if (!rule) continue;
      out.set(table.id, {
        pricePerHour: money(rule.pricePerHour).toFixed(2),
        tariffName: rule.name ?? null,
      });
    }
    return out;
  }

  /** Счета идущих игр и столы, за которыми эти счета открыты. */
  private async billsOf(sessions: readonly SessionRow[]): Promise<Map<string, GameBill>> {
    const ids = sessions.map((s) => s.orderId).filter((v): v is string => !!v);
    if (!ids.length) return new Map();
    const orders = await this.prisma.order.findMany({
      where: { id: { in: ids } },
      select: { id: true, orderNumber: true, total: true, tableId: true },
    });
    const tableIds = orders.map((o) => o.tableId).filter((v): v is string => !!v);
    const tables = await this.prisma.diningTable.findMany({
      where: { id: { in: tableIds } },
      select: { id: true, name: true },
    });
    const names = new Map(tables.map((t) => [t.id, t.name]));
    return new Map(
      orders.map((o) => [o.id, { ...o, tableName: o.tableId ? (names.get(o.tableId) ?? null) : null }]),
    );
  }

  async timersByTable(branchId: string): Promise<Map<string, TableTimer>> {
    const sessions = await this.prisma.tableSession.findMany({
      where: { branchId, status: { not: 'CLOSED' } },
    });
    const out = new Map<string, TableTimer>();
    if (!sessions.length) return out;

    const tz = await this.timeZone(branchId);
    const tariffs = await this.tariffsOf(branchId);
    const bills = await this.billsOf(sessions);
    const now = tableTimeNow();
    for (const session of sessions) {
      const place = await this.placeOf(branchId, session.tableId).catch(() => null);
      if (!place) continue;
      const live = await this.liveOf(session, place, tariffs, tz, now);
      out.set(session.tableId, {
        id: live.id,
        status: live.status,
        startedAt: live.startedAt,
        resumedAt: live.resumedAt,
        pausedMinutes: live.pausedMinutes,
        minutes: live.minutes,
        seconds: live.seconds,
        amount: live.amount,
        prepaidEndsAt: live.prepaidEndsAt,
        prepaidWarning: live.prepaidWarning,
        prepaidOver: live.prepaidOver,
        ...billPlace(session.orderId ? bills.get(session.orderId) : undefined),
      });
    }
    return out;
  }

  async board(ctx: RequestContext) {
    const tz = await this.timeZone(ctx.branchId);
    const tariffs = await this.tariffsOf(ctx.branchId);
    const now = tableTimeNow();

    const sessions = await this.prisma.tableSession.findMany({
      where: { branchId: ctx.branchId, status: { not: 'CLOSED' } },
    });
    const tables = await this.prisma.diningTable.findMany({
      where: {
        AND: [
          { hall: { branchId: ctx.branchId } },
          shownTables(sessions.map((s) => s.tableId)),
        ],
      },
      include: { hall: { select: { id: true, name: true, sortOrder: true } } },
    });
    tables.sort((a, b) => (a.hallId === b.hallId ? 0 : comparePlaces(a.hall, b.hall)) || comparePlaces(a, b));
    const byTable = new Map(sessions.map((s) => [s.tableId, s]));
    const byOrder = await this.billsOf(sessions);

    const marked = new Set(
      tables.filter((t) => t.timeOnly).map((t) => t.hallId),
    );
    const items = [] as unknown[];
    for (const table of tables) {
      const place: TablePlace = {
        tableId: table.id,
        hallId: table.hallId,
        timeOnly: table.timeOnly,
        hallHasTimeOnly: marked.has(table.hallId),
      };
      const rule = tariffOrLast(tariffs, now, place, tz);
      const session = byTable.get(table.id);
      const live = session
        ? await this.liveOf(session, place, tariffs, tz, now)
        : null;
      const order = session?.orderId ? byOrder.get(session.orderId) : null;
      items.push({
        tableId: table.id,
        tableName: table.name,
        hallId: table.hallId,
        hallName: table.hall.name,
        status: table.status,
        sellsTime: !!rule,
        pricePerHour: rule ? money(rule.pricePerHour).toFixed(2) : null,
        tariffName: rule?.name ?? null,
        session: live,
        orderId: session?.orderId ?? null,
        orderNumber: order?.orderNumber ?? null,
        orderTableId: order?.tableId ?? null,
        orderTableName: order?.tableName ?? null,
        billTotal: order ? order.total.toFixed(2) : null,
      });
    }
    return { now: now.toISOString(), items };
  }

  /**
   * Отчёт по столам: часы занятости и выручка на стол.
   *
   * Главный отчёт бильярдной. Выручка делится на время и еду: без этого
   * владелец не поймёт, на чём зарабатывает заведение, а средний чек и
   * наценка смешают часы с кухней.
   */
  async report(ctx: RequestContext, range: { from?: string; to?: string }) {
    const from = range.from ? new Date(range.from) : new Date(Date.now() - 7 * 86_400_000);
    const to = range.to ? new Date(range.to) : tableTimeNow();

    const spans = await this.prisma.$queryRaw<
      { table_id: string; minutes: number | null; amount: Prisma.Decimal | null; sessions: bigint }[]
    >(Prisma.sql`
      SELECT s."table_id"            AS table_id,
             SUM(sp."minutes")       AS minutes,
             SUM(sp."amount")        AS amount,
             COUNT(DISTINCT s."id")  AS sessions
        FROM "table_sessions" s
        JOIN "table_session_spans" sp ON sp."session_id" = s."id"
       WHERE s."branch_id" = ${ctx.branchId}::uuid
         AND s."started_at" >= ${from}
         AND s."started_at" < ${to}
       GROUP BY s."table_id"
    `);

    // Еда этих же столов за тот же период: строки заказов без услуг.
    const food = await this.prisma.$queryRaw<{ table_id: string; amount: Prisma.Decimal | null }[]>(
      Prisma.sql`
        SELECT o."table_id" AS table_id, SUM(oi."total_price") AS amount
          FROM "orders" o
          JOIN "order_items" oi ON oi."order_id" = o."id"
         WHERE o."branch_id" = ${ctx.branchId}::uuid
           AND o."table_id" IS NOT NULL
           AND o."created_at" >= ${from}
           AND o."created_at" < ${to}
           AND o."order_status" <> 'CANCELLED'
         GROUP BY o."table_id"
      `,
    );

    const tables = await this.prisma.diningTable.findMany({
      where: { hall: { branchId: ctx.branchId } },
      include: { hall: { select: { id: true, name: true, sortOrder: true, deletedAt: true } } },
    });
    tables.sort((a, b) => (a.hallId === b.hallId ? 0 : comparePlaces(a.hall, b.hall)) || comparePlaces(a, b));
    const timeBy = new Map(spans.map((r) => [r.table_id, r]));
    const foodBy = new Map(food.map((r) => [r.table_id, r.amount ?? ZERO]));

    const hours = Math.max(1, (to.getTime() - from.getTime()) / 3_600_000);
    // Удалённый стол остаётся в отчёте за те дни, когда на нём играли или ели.
    const seen = tables.filter((t) => !(t.deletedAt || t.hall.deletedAt) || timeBy.has(t.id) || foodBy.has(t.id));
    const rows = seen.map((t) => {
      const time = timeBy.get(t.id);
      const minutes = Number(time?.minutes ?? 0);
      const timeAmount: Money = time?.amount ? money(time.amount) : ZERO;
      const foodAmount: Money = money(foodBy.get(t.id) ?? ZERO);
      return {
        tableId: t.id,
        tableName: t.name,
        hallName: t.hall.name,
        sessions: Number(time?.sessions ?? 0),
        minutes,
        hoursPlayed: (minutes / 60).toFixed(1),
        // Загрузка: сколько процентов времени периода стол был занят.
        occupancy: Math.min(100, Math.round((minutes / 60 / hours) * 100)),
        timeRevenue: timeAmount.toFixed(2),
        foodRevenue: round2(foodAmount).toFixed(2),
        revenue: round2(timeAmount.add(foodAmount)).toFixed(2),
        perHour: minutes > 0 ? round2(timeAmount.mul(60).div(minutes)).toFixed(2) : '0.00',
      };
    });

    const total = rows.reduce(
      (acc, r) => ({
        minutes: acc.minutes + r.minutes,
        time: acc.time.add(money(r.timeRevenue)),
        food: acc.food.add(money(r.foodRevenue)),
      }),
      { minutes: 0, time: ZERO, food: ZERO },
    );

    return {
      from: from.toISOString(),
      to: to.toISOString(),
      rows,
      total: {
        minutes: total.minutes,
        hoursPlayed: (total.minutes / 60).toFixed(1),
        timeRevenue: round2(total.time).toFixed(2),
        foodRevenue: round2(total.food).toFixed(2),
        revenue: round2(total.time.add(total.food)).toFixed(2),
      },
    };
  }

  /// Сеансы стола за период — для разбора спора с гостем.
  async history(ctx: RequestContext, params: { tableId?: string; limit?: number }) {
    const rows = await this.prisma.tableSession.findMany({
      where: {
        branchId: ctx.branchId,
        ...(params.tableId ? { tableId: params.tableId } : {}),
      },
      orderBy: { startedAt: 'desc' },
      take: Math.min(200, Math.max(1, params.limit ?? 50)),
    });
    const spans = rows.length
      ? await this.prisma.tableSessionSpan.findMany({
          where: { sessionId: { in: rows.map((r) => r.id) } },
          orderBy: { startedAt: 'asc' },
        })
      : [];
    const bySession = new Map<string, typeof spans>();
    for (const s of spans) {
      const list = bySession.get(s.sessionId) ?? [];
      list.push(s);
      bySession.set(s.sessionId, list);
    }
    return rows.map((r) => ({
      id: r.id,
      tableId: r.tableId,
      orderId: r.orderId,
      status: r.status,
      startedAt: r.startedAt.toISOString(),
      endedAt: r.endedAt?.toISOString() ?? null,
      minutesBilled: r.minutesBilled,
      /// Сколько стол реально играл: без пауз и до минималки с округлением.
      minutesPlayed: playedMinutes(r),
      pausedMinutes: Math.round(r.pausedSeconds / 60),
      amount: r.amount.toFixed(2),
      movedFromSessionId: r.movedFromSessionId,
      spans: (bySession.get(r.id) ?? []).map((s) => ({
        name: s.nameSnapshot,
        startedAt: s.startedAt.toISOString(),
        endedAt: s.endedAt.toISOString(),
        minutes: s.minutes,
        pricePerHour: s.pricePerHour.toFixed(2),
        amount: s.amount.toFixed(2),
      })),
    }));
  }

  // ───────────────────────── внутреннее ─────────────────────────

  private async owned(branchId: string, id: string): Promise<SessionRow> {
    const row = await this.prisma.tableSession.findUnique({ where: { id } });
    if (!row || row.branchId !== branchId) throw new NotFoundException('Сеанс не найден');
    return row;
  }

  private async placeOf(
    branchId: string,
    tableId: string,
  ): Promise<TablePlace & { name: string }> {
    const table = await this.prisma.diningTable.findUnique({
      where: { id: tableId },
      include: { hall: true },
    });
    if (!table || table.hall.branchId !== branchId) {
      throw new NotFoundException('Стол не найден');
    }
    // Стол, объединённый в банкет, играет под головным: счёт у него один.
    const head = table.parentTableId
      ? await this.prisma.diningTable.findUnique({
          where: { id: table.parentTableId },
          include: { hall: true },
        })
      : table;
    const live = head ?? table;
    return {
      tableId: live.id,
      hallId: live.hallId,
      name: live.name,
      timeOnly: live.timeOnly,
      hallHasTimeOnly: await this.hallHasTimeOnly(live.hallId),
    };
  }

  /// Размечен ли зал на бильярдные столы.
  ///
  /// От этого зависит, достаёт ли правило на зал до обычных столиков: в
  /// размеченном зале — нет (Расул, 16 дек 2026), в прежних кафе, где
  /// признак не ставили, — да, как и раньше.
  private async hallHasTimeOnly(hallId: string | null): Promise<boolean> {
    if (!hallId) return false;
    const marked = await this.prisma.diningTable.count({
      where: { hallId, timeOnly: true, deletedAt: null },
    });
    return marked > 0;
  }

  private async tariffsOf(branchId: string): Promise<TimeTariff[]> {
    const rows = await this.prisma.tableTariff.findMany({
      where: { branchId, deletedAt: null, isActive: true },
    });
    return rows.map((t) => ({
      id: t.id,
      name: t.name,
      hallId: t.hallId,
      tableId: t.tableId,
      daysMask: t.daysMask,
      fromMinute: t.fromMinute,
      toMinute: t.toMinute,
      pricePerHour: t.pricePerHour,
      minMinutes: t.minMinutes,
      roundingMinutes: t.roundingMinutes,
      sortOrder: t.sortOrder,
    }));
  }

  private async timeZone(branchId: string): Promise<string> {
    const branch = await this.prisma.branch.findUnique({
      where: { id: branchId },
      select: { timezone: true },
    });
    return branch?.timezone || DEFAULT_TZ;
  }

  private hhmm(at: Date, tz: string): string {
    return new Intl.DateTimeFormat('ru-RU', {
      timeZone: tz,
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(at);
  }

  /// Цепочка переносов: с какого стола игра началась и через какие прошла.
  private async chainOf(session: SessionRow): Promise<SessionRow[]> {
    const chain = [session];
    let cursor = session;
    for (let guard = 0; guard < 20 && cursor.movedFromSessionId; guard++) {
      const parent = await this.prisma.tableSession.findUnique({
        where: { id: cursor.movedFromSessionId },
      });
      if (!parent) break;
      chain.unshift(parent);
      cursor = parent;
    }
    return chain;
  }

  private async namesOf(chain: SessionRow[]): Promise<string[]> {
    const tables = await this.prisma.diningTable.findMany({
      where: { id: { in: chain.map((s) => s.tableId) } },
      select: { id: true, name: true },
    });
    const byId = new Map(tables.map((t) => [t.id, t.name]));
    return chain.map((s) => byId.get(s.tableId) ?? '—');
  }

  private async writeSpans(
    tx: Prisma.TransactionClient,
    session: SessionRow,
    place: TablePlace,
    tariffs: readonly TimeTariff[],
    tz: string,
    from: Date,
    to: Date,
  ) {
    const spans = splitSpans({ tariffs, place, timeZone: tz, from, to });
    for (const s of spans) {
      await tx.tableSessionSpan.create({
        data: {
          sessionId: session.id,
          tariffId: s.tariffId,
          startedAt: s.startedAt,
          endedAt: s.endedAt,
          pricePerHour: s.pricePerHour,
          minutes: Math.round(s.minutes),
          amount: s.amount,
          nameSnapshot: s.name,
        },
      });
    }
  }

  /// Живой счётчик: отрезки, уже записанные, плюс тот, что идёт сейчас.
  private async liveOf(
    session: SessionRow,
    place: TablePlace,
    tariffs: readonly TimeTariff[],
    tz: string,
    now: Date,
  ) {
    const chain = await this.chainOf(session);
    const stored = await this.prisma.tableSessionSpan.findMany({
      where: { sessionId: { in: chain.map((s) => s.id) } },
      orderBy: { startedAt: 'asc' },
    });
    const past: TimeSpan[] = stored.map(spanOf);
    const running =
      session.status === 'RUNNING'
        ? splitSpans({ tariffs, place, timeZone: tz, from: session.resumedAt, to: now })
        : [];
    const all = [...past, ...running];
    const minutes = all.reduce((sum, s) => sum + s.minutes, 0);
    const amount = round2(all.reduce((sum, s) => sum.add(s.amount), ZERO));

    // Предел считается от начала всей игры, а не от переноса, и стоит вместе
    // с часами, пока они на паузе.
    const pausedNow =
      session.status === 'PAUSED' && session.pausedAt
        ? Math.max(0, now.getTime() - session.pausedAt.getTime())
        : 0;
    const prepaidEndsAt =
      session.prepaidMinutes != null
        ? new Date(
            chain[0].startedAt.getTime() +
              session.prepaidMinutes * 60_000 +
              session.pausedSeconds * 1000 +
              pausedNow,
          )
        : null;

    return {
      id: session.id,
      status: session.status,
      startedAt: session.startedAt.toISOString(),
      resumedAt: session.resumedAt.toISOString(),
      pausedAt: session.pausedAt?.toISOString() ?? null,
      pausedMinutes: Math.round(session.pausedSeconds / 60),
      guestsCount: session.guestsCount,
      minutes: Math.floor(minutes),
      /// Те же минуты, но целыми секундами: касса рисует часы «1:40:05» и
      /// без этого начинала бы счёт с круглой минуты, отставая до 59 секунд.
      seconds: Math.floor(minutes * 60),
      amount: amount.toFixed(2),
      prepaidMinutes: session.prepaidMinutes,
      prepaidEndsAt: prepaidEndsAt?.toISOString() ?? null,
      /// Оплаченное время кончается через пять минут или уже кончилось:
      /// касса подсвечивает стол, но света сама не гасит.
      prepaidWarning:
        prepaidEndsAt != null &&
        prepaidEndsAt.getTime() - now.getTime() <= PREPAID_WARN_MINUTES * 60_000,
      prepaidOver: prepaidEndsAt != null && prepaidEndsAt.getTime() <= now.getTime(),
      note: session.note,
      movedFromSessionId: session.movedFromSessionId,
    };
  }

  private async view(
    session: SessionRow,
    ctxData: { tariffs?: readonly TimeTariff[]; tz?: string; place?: TablePlace },
  ) {
    const tz = ctxData.tz ?? (await this.timeZone(session.branchId));
    const tariffs = ctxData.tariffs ?? (await this.tariffsOf(session.branchId));
    const place = ctxData.place ?? (await this.placeOf(session.branchId, session.tableId));
    const live = await this.liveOf(session, place, tariffs, tz, tableTimeNow());
    return {
      ...live,
      tableId: session.tableId,
      orderId: session.orderId,
      minutesBilled: session.minutesBilled,
      billedAmount: session.amount.toFixed(2),
    };
  }
}

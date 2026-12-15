import { Prisma } from '@prisma/client';
import { minutesInZone } from '../settings/opening-hours';
import { money, round2, ZERO, type Money } from '../../common/utils/money';

/**
 * Цена часа стола и как её применяют.
 *
 * Всё здесь — чистые функции: ни базы, ни запросов. Деньги бильярдной
 * считаются минутами, и спорить с гостем приходится цифрами, поэтому расчёт
 * живёт отдельно от сервиса и проверяется тестами.
 */
export interface TimeTariff {
  id: string;
  name: string;
  /** Зал или один стол. Оба пусты — правило на весь филиал. */
  hallId: string | null;
  tableId: string | null;
  /** Биты ISO: 1 пн, 2 вт, 4 ср, 8 чт, 16 пт, 32 сб, 64 вс. */
  daysMask: number;
  fromMinute: number;
  /** Меньше или равно fromMinute — окно через полночь (22:00–06:00). */
  toMinute: number;
  pricePerHour: Prisma.Decimal.Value;
  minMinutes: number;
  roundingMinutes: number;
  sortOrder: number;
}

export interface TimeSpan {
  tariffId: string | null;
  name: string;
  startedAt: Date;
  endedAt: Date;
  /** Минуты этого отрезка; целые только после billSession. */
  minutes: number;
  pricePerHour: Money;
  amount: Money;
}

/** Время, которое ни одно правило не накрывает, стоит ноль — но считается. */
export const FREE_SPAN_NAME = 'Без тарифа';

const DAY = 1440;

/** Бит дня недели, как его хранит days_mask. Intl отдаёт 0 для воскресенья. */
export function dayBit(weekday: number): number {
  return weekday === 0 ? 64 : 1 << (weekday - 1);
}

/** Длина окна правила в минутах; 0–1440 и равные концы значат «весь день». */
export function windowLength(t: Pick<TimeTariff, 'fromMinute' | 'toMinute'>): number {
  const span = (t.toMinute - t.fromMinute + DAY) % DAY;
  return span === 0 ? DAY : span;
}

/**
 * Действует ли правило в эту минуту.
 *
 * Окно через полночь принадлежит дню, в котором началось: «ночь пятницы
 * 22:00–06:00» накрывает субботу в два часа, и день проверяется у пятницы.
 */
export function covers(t: TimeTariff, minutes: number, weekday: number): boolean {
  const crosses = t.toMinute <= t.fromMinute;
  if (!crosses) {
    if (!(t.daysMask & dayBit(weekday))) return false;
    return minutes >= t.fromMinute && minutes < t.toMinute;
  }
  if (minutes >= t.fromMinute) return (t.daysMask & dayBit(weekday)) !== 0;
  if (minutes < t.toMinute) {
    const prev = (weekday + 6) % 7;
    return (t.daysMask & dayBit(prev)) !== 0;
  }
  return false;
}

/** Правило для стола: стол важнее зала, зал важнее филиала. */
function scopeRank(t: TimeTariff): number {
  if (t.tableId) return 3;
  if (t.hallId) return 2;
  return 1;
}

export interface TablePlace {
  tableId: string;
  hallId: string | null;
  /** Стол продаётся только временем — бильярд, приставка, караоке. */
  timeOnly?: boolean;
  /** В этом зале есть хотя бы один стол «только время». */
  hallHasTimeOnly?: boolean;
}

export function fitsPlace(t: TimeTariff, place: TablePlace): boolean {
  if (t.tableId) return t.tableId === place.tableId;
  // Правило на зал в размеченном зале достаёт только до бильярдных столов.
  //
  // Расул, 16 дек 2026: «Создай просто 2 тарифа. VIP и Default» — одно
  // правило на все восемь столов зала, то есть на зал. Но в том же зале
  // стоят восемь обычных столиков, и правило на зал накрыло бы и их:
  // гостю, который пришёл поужинать, насчитали бы часы.
  //
  // Если в зале не размечен ни один стол, правило действует на весь зал,
  // как и раньше: караоке-комнаты, где время продают и едят прямо там,
  // признака не ставят.
  if (place.hallHasTimeOnly && !place.timeOnly) return false;
  if (t.hallId) return t.hallId === place.hallId;
  return true;
}

/**
 * Какое правило действует в эту минуту: сначала самое узкое по месту, потом
 * самое узкое по времени (вечернее важнее круглосуточного), потом порядок в
 * списке и id — чтобы два равных правила всегда решались одинаково.
 */
export function tariffAt(
  tariffs: readonly TimeTariff[],
  at: Date,
  place: TablePlace,
  timeZone: string,
): TimeTariff | null {
  const { minutes, weekday } = minutesInZone(at, timeZone);
  const live = tariffs.filter((t) => fitsPlace(t, place) && covers(t, minutes, weekday));
  if (live.length === 0) return null;
  return live.sort(
    (a, b) =>
      scopeRank(b) - scopeRank(a) ||
      windowLength(a) - windowLength(b) ||
      a.sortOrder - b.sortOrder ||
      a.id.localeCompare(b.id),
  )[0];
}

/** Сколько минут после закрытия окна ещё держится его цена. */
export const TAIL_MINUTES = 12 * 60;

/**
 * Правило на эту минуту — а если окна кончились, то последнее из них.
 *
 * Тарифы зала заводят до 24:00, а зал играет за полночь: раньше такая игра
 * после двенадцати шла бесплатно, а новую нельзя было начать. Теперь цена
 * последнего окна держится, пока не начнётся следующее (но не дольше
 * двенадцати часов: стол, который продаётся только в выходные, в среду
 * по-прежнему не продаётся).
 */
export function tariffOrLast(
  tariffs: readonly TimeTariff[],
  at: Date,
  place: TablePlace,
  timeZone: string,
): TimeTariff | null {
  const live = tariffAt(tariffs, at, place, timeZone);
  if (live) return live;
  const { minutes } = minutesInZone(at, timeZone);
  const ends = [
    ...new Set(
      tariffs
        .filter((t) => fitsPlace(t, place))
        .map((t) => (minutes - t.toMinute + 2 * DAY) % DAY),
    ),
  ]
    .filter((ago) => ago <= TAIL_MINUTES)
    .sort((a, b) => a - b);
  for (const ago of ends) {
    // Минута до конца окна: именно в ней правило ещё действовало.
    const last = tariffAt(tariffs, new Date(at.getTime() - (ago + 1) * 60_000), place, timeZone);
    if (last) return last;
  }
  return null;
}

/**
 * Ближайшая минута, в которой может смениться правило: край любого окна или
 * полночь (с ней меняется день недели). Так разбивка не перебирает минуты по
 * одной и всё равно не пропускает переход.
 */
export function nextBoundary(
  tariffs: readonly TimeTariff[],
  at: Date,
  place: TablePlace,
  timeZone: string,
): Date {
  const { minutes } = minutesInZone(at, timeZone);
  const edges = [DAY - minutes];
  for (const t of tariffs) {
    if (!fitsPlace(t, place)) continue;
    for (const edge of [t.fromMinute, t.toMinute]) {
      const delta = (edge - minutes + DAY) % DAY;
      edges.push(delta === 0 ? DAY : delta);
    }
  }
  const step = Math.min(...edges.filter((d) => d > 0));
  // Секунды внутри минуты отбрасывать нельзя: сеанс начался в 18:40:30, и
  // граница в 19:00 от него в 19 с половиной минутах, а не в 20.
  const seconds = at.getSeconds() + at.getMilliseconds() / 1000;
  return new Date(at.getTime() + step * 60_000 - seconds * 1000);
}

const minutesBetween = (a: Date, b: Date) => Math.max(0, (b.getTime() - a.getTime()) / 60_000);

/**
 * Разбить отрезок времени на куски по правилам цены. Сеанс, перешедший с
 * дневной цены на вечернюю, вернётся двумя кусками — и ровно так попадёт в
 * чек.
 */
export function splitSpans(input: {
  tariffs: readonly TimeTariff[];
  place: TablePlace;
  timeZone: string;
  from: Date;
  to: Date;
}): TimeSpan[] {
  const { tariffs, place, timeZone, from, to } = input;
  const spans: TimeSpan[] = [];
  let cursor = from;
  // Хватает на неделю непрерывной игры: дальше — испорченные данные, и
  // бесконечный цикл в кассе хуже обрезанного счёта.
  for (let guard = 0; guard < 400 && cursor < to; guard++) {
    const t = tariffOrLast(tariffs, cursor, place, timeZone);
    const boundary = nextBoundary(tariffs, cursor, place, timeZone);
    const end = boundary < to ? boundary : to;
    const minutes = minutesBetween(cursor, end);
    if (minutes > 0) {
      const price = t ? money(t.pricePerHour) : ZERO;
      spans.push({
        tariffId: t?.id ?? null,
        name: t?.name ?? FREE_SPAN_NAME,
        startedAt: cursor,
        endedAt: end,
        minutes,
        pricePerHour: price,
        amount: round2(price.mul(minutes).div(60)),
      });
    }
    cursor = end;
  }
  // Два куска подряд по одному правилу — это полночь, а не смена цены: в
  // чеке они должны стоять одной строкой.
  return mergeAdjacent(spans);
}

function mergeAdjacent(spans: TimeSpan[]): TimeSpan[] {
  const out: TimeSpan[] = [];
  for (const s of spans) {
    const last = out[out.length - 1];
    if (last && last.tariffId === s.tariffId && last.endedAt.getTime() === s.startedAt.getTime()) {
      last.endedAt = s.endedAt;
      last.minutes += s.minutes;
      last.amount = round2(last.pricePerHour.mul(last.minutes).div(60));
      continue;
    }
    out.push({ ...s });
  }
  return out;
}

/** Округление вверх до шага: 61 минута при шаге 15 — это 75. */
export function ceilTo(minutes: number, step: number): number {
  const s = Math.max(1, Math.floor(step));
  return Math.ceil(minutes / s) * s;
}

export interface Bill {
  spans: TimeSpan[];
  /** Минуты к оплате: после минималки и округления. */
  minutesBilled: number;
  /** Минуты, которые гость действительно играл (без паузы). */
  minutesPlayed: number;
  amount: Money;
}

/**
 * Посчитать счёт за время.
 *
 * Минималка и шаг округления берутся у правила, которое действовало в минуту
 * открытия сеанса: гость сел на известных ему условиях, и смена цены в
 * девять вечера не должна менять их задним числом.
 *
 * Добавленные округлением минуты дописываются к последнему отрезку — по той
 * цене, которая действовала в конце игры.
 */
export function billSession(input: {
  spans: readonly TimeSpan[];
  minMinutes: number;
  roundingMinutes: number;
}): Bill {
  const played = input.spans.reduce((sum, s) => sum + s.minutes, 0);
  const minutesPlayed = Math.ceil(played - 1e-9);
  const minutesBilled = Math.max(
    Math.max(0, Math.floor(input.minMinutes)),
    ceilTo(minutesPlayed, input.roundingMinutes),
  );

  // Целые минуты — нарастающим итогом: если округлять каждый отрезок сам по
  // себе, потерянные доли собираются на последнем, и партии одного игрока
  // доплачивал бы другой.
  let exact = 0;
  let given = 0;
  const spans = input.spans.map((s) => {
    exact += s.minutes;
    const upTo = Math.floor(exact + 1e-9);
    const minutes = upTo - given;
    given = upTo;
    return { ...s, minutes };
  });
  if (spans.length === 0) {
    return { spans: [], minutesBilled: 0, minutesPlayed: 0, amount: ZERO };
  }
  const whole = spans.reduce((sum, s) => sum + s.minutes, 0);
  spans[spans.length - 1].minutes += Math.max(0, minutesBilled - whole);
  for (const s of spans) s.amount = round2(s.pricePerHour.mul(s.minutes).div(60));

  const amount = round2(spans.reduce((sum, s) => sum.add(s.amount), ZERO));
  return { spans, minutesBilled, minutesPlayed, amount };
}

/** «1 ч 40 мин» — то, что гость читает в чеке. */
export function humanMinutes(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = Math.round(minutes % 60);
  if (h === 0) return `${m} мин`;
  if (m === 0) return `${h} ч`;
  return `${h} ч ${m} мин`;
}

// ───────────────────────── партии ─────────────────────────

/**
 * Партия записана в имени отрезка: «VIP · день · партия 3: Мурат, Аман».
 *
 * Отрезок и так хранит начало, конец и деньги партии — не хватало только
 * того, кто платит. В имени это видно везде, где отрезки уже показывают, и
 * боксу с облаком не нужна новая колонка.
 */
const ROUND = /^(.*) · партия (\d+): (.+)$/;
const NAME_LIMIT = 120;

export function roundOf(name: string): { tariff: string; no: number; payers: string[] } | null {
  const m = ROUND.exec(name);
  if (!m) return null;
  return { tariff: m[1], no: Number(m[2]), payers: m[3].split(', ') };
}

export function withRound(tariff: string, no: number, payers: readonly string[]): string {
  const tail = ` · партия ${no}: ${payers.join(', ')}`;
  return `${tariff.slice(0, NAME_LIMIT - tail.length)}${tail}`;
}

export interface GameRound {
  /** Номер партии; null — время, которое ещё никому не записали. */
  no: number | null;
  payers: string[];
  startedAt: Date;
  endedAt: Date;
  minutes: number;
  amount: Money;
}

/** Отрезки по партиям: партия через границу цены — два отрезка, но одна. */
export function roundsOf(spans: readonly TimeSpan[]): GameRound[] {
  const out: GameRound[] = [];
  for (const s of spans) {
    const r = roundOf(s.name);
    const no = r?.no ?? null;
    const last = out[out.length - 1];
    if (last && last.no === no) {
      last.endedAt = s.endedAt;
      last.minutes += s.minutes;
      last.amount = round2(last.amount.add(s.amount));
      continue;
    }
    out.push({
      no,
      payers: r?.payers ?? [],
      startedAt: s.startedAt,
      endedAt: s.endedAt,
      minutes: s.minutes,
      amount: money(s.amount),
    });
  }
  return out;
}

/** Поделить сумму поровну до копейки: остаток достаётся последнему. */
export function shareOut(amount: Money, parts: number): Money[] {
  const each = round2(amount.div(parts));
  const out = Array.from({ length: parts }, () => each);
  out[parts - 1] = round2(amount.sub(each.mul(parts - 1)));
  return out;
}

export interface PayerTotal {
  /** null — время без отметки, оно общее. */
  name: string | null;
  minutes: number;
  amount: Money;
}

/** Кто сколько должен: партии игрока суммой, общее время — последним. */
export function payerTotals(rounds: readonly GameRound[]): PayerTotal[] {
  const by = new Map<string | null, PayerTotal>();
  const add = (name: string | null, minutes: number, amount: Money) => {
    const row = by.get(name) ?? { name, minutes: 0, amount: ZERO };
    row.minutes += minutes;
    row.amount = round2(row.amount.add(amount));
    by.set(name, row);
  };
  for (const r of rounds) {
    if (!r.payers.length) {
      add(null, r.minutes, r.amount);
      continue;
    }
    const money_ = shareOut(r.amount, r.payers.length);
    const minutes = shareMinutes(r.minutes, r.payers.length);
    r.payers.forEach((p, i) => add(p, minutes[i], money_[i]));
  }
  const rows = [...by.values()];
  return [...rows.filter((r) => r.name !== null), ...rows.filter((r) => r.name === null)];
}

function shareMinutes(minutes: number, parts: number): number[] {
  const each = Math.floor(minutes / parts);
  const out = Array.from({ length: parts }, () => each);
  out[parts - 1] = minutes - each * (parts - 1);
  return out;
}

/**
 * Секунды между последней партией и «Стоп» — не отдельная игра: без этого
 * счёт заканчивался бы строкой «общее · 1 мин», о которой никто не играл.
 */
export function withoutCrumbs(spans: readonly TimeSpan[]): TimeSpan[] {
  const last = spans.map((s) => roundOf(s.name)).findLastIndex((r) => r !== null);
  if (last < 0) return [...spans];
  const rest = spans.slice(last + 1).reduce((n, s) => n + s.minutes, 0);
  if (rest >= 1) return [...spans];
  const round = roundOf(spans[last].name)!;
  return spans.map((s, i) => (i > last ? { ...s, name: withRound(s.name, round.no, round.payers) } : s));
}

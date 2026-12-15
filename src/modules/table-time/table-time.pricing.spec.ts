import {
  billSession,
  ceilTo,
  covers,
  dayBit,
  humanMinutes,
  splitSpans,
  tariffAt,
  windowLength,
  type TimeTariff,
} from './table-time.pricing';

const TZ = 'Asia/Ashgabat'; // +05, без перехода на летнее время

function tariff(over: Partial<TimeTariff> & { id: string }): TimeTariff {
  return {
    name: over.name ?? 'Тариф',
    hallId: null,
    tableId: null,
    daysMask: 127,
    fromMinute: 0,
    toMinute: 1440,
    pricePerHour: 100,
    minMinutes: 0,
    roundingMinutes: 1,
    sortOrder: 0,
    ...over,
  };
}

/** Местное время бильярдной в Date: Ашхабад на пять часов впереди UTC. */
const local = (iso: string) => new Date(`${iso}+05:00`);

const place = { tableId: 't1', hallId: 'h1' };

describe('время стола: какое правило действует', () => {
  it('вечер дороже дня, и вечернее правило важнее круглосуточного', () => {
    const all = tariff({ id: 'day', name: 'День', pricePerHour: 40 });
    const evening = tariff({
      id: 'eve',
      name: 'Вечер',
      fromMinute: 18 * 60,
      toMinute: 24 * 60,
      pricePerHour: 70,
    });
    const tariffs = [all, evening];
    expect(tariffAt(tariffs, local('2026-12-14T15:00:00'), place, TZ)?.id).toBe('day');
    expect(tariffAt(tariffs, local('2026-12-14T19:30:00'), place, TZ)?.id).toBe('eve');
  });

  it('правило стола важнее правила зала, а зала — важнее филиала', () => {
    const tariffs = [
      tariff({ id: 'branch', pricePerHour: 40 }),
      tariff({ id: 'hall', hallId: 'h1', pricePerHour: 60 }),
      tariff({ id: 'table', tableId: 't1', pricePerHour: 90 }),
    ];
    expect(tariffAt(tariffs, local('2026-12-14T15:00:00'), place, TZ)?.id).toBe('table');
    expect(tariffAt(tariffs, local('2026-12-14T15:00:00'), { tableId: 't9', hallId: 'h1' }, TZ)?.id).toBe('hall');
    expect(tariffAt(tariffs, local('2026-12-14T15:00:00'), { tableId: 't9', hallId: 'h9' }, TZ)?.id).toBe('branch');
  });

  it('выходные считаются по своему правилу', () => {
    const weekend = tariff({ id: 'wknd', daysMask: dayBit(6) | dayBit(0), pricePerHour: 90 });
    const weekday = tariff({ id: 'week', daysMask: 31, pricePerHour: 50 });
    const tariffs = [weekday, weekend];
    // 2026-12-14 — понедельник, 2026-12-19 — суббота.
    expect(tariffAt(tariffs, local('2026-12-14T13:00:00'), place, TZ)?.id).toBe('week');
    expect(tariffAt(tariffs, local('2026-12-19T13:00:00'), place, TZ)?.id).toBe('wknd');
  });

  it('ночное окно принадлежит дню, в котором началось', () => {
    // Ночь с пятницы на субботу: правило стоит на пятнице (бит 16).
    const night = tariff({ id: 'night', daysMask: 16, fromMinute: 22 * 60, toMinute: 6 * 60 });
    // 2026-12-18 — пятница.
    expect(covers(night, 23 * 60, 5)).toBe(true); // пятница, 23:00
    expect(covers(night, 2 * 60, 6)).toBe(true); // суббота, 02:00 — та же ночь
    expect(covers(night, 2 * 60, 5)).toBe(false); // ночь с четверга правилу чужая
    expect(windowLength(night)).toBe(8 * 60);
  });

  it('стол, который не накрыло ни одно правило, временем не торгует', () => {
    const only = tariff({ id: 'vip', hallId: 'vip-hall' });
    expect(tariffAt([only], local('2026-12-14T15:00:00'), place, TZ)).toBeNull();
  });
});

describe('время стола: разбивка на отрезки', () => {
  const day = tariff({ id: 'day', name: 'День', fromMinute: 10 * 60, toMinute: 18 * 60, pricePerHour: 40 });
  const evening = tariff({ id: 'eve', name: 'Вечер', fromMinute: 18 * 60, toMinute: 24 * 60, pricePerHour: 70 });

  it('сеанс через границу цены — два отрезка, каждый по своей цене', () => {
    const spans = splitSpans({
      tariffs: [day, evening],
      place,
      timeZone: TZ,
      from: local('2026-12-14T17:30:00'),
      to: local('2026-12-14T19:00:00'),
    });
    expect(spans.map((s) => [s.name, s.minutes, s.amount.toFixed(2)])).toEqual([
      ['День', 30, '20.00'],
      ['Вечер', 60, '70.00'],
    ]);
  });

  it('полночь не режет счёт, если цена та же', () => {
    const roundClock = tariff({ id: 'all', name: 'Круглосуточно', pricePerHour: 60 });
    const spans = splitSpans({
      tariffs: [roundClock],
      place,
      timeZone: TZ,
      from: local('2026-12-14T23:30:00'),
      to: local('2026-12-15T00:30:00'),
    });
    expect(spans).toHaveLength(1);
    expect(spans[0].minutes).toBe(60);
    expect(spans[0].amount.toFixed(2)).toBe('60.00');
  });

  it('время без тарифа считается, но стоит ноль', () => {
    const spans = splitSpans({
      tariffs: [evening],
      place,
      timeZone: TZ,
      from: local('2026-12-14T17:00:00'),
      to: local('2026-12-14T18:30:00'),
    });
    expect(spans.map((s) => [s.name, s.minutes, s.amount.toFixed(2)])).toEqual([
      ['Без тарифа', 60, '0.00'],
      ['Вечер', 30, '35.00'],
    ]);
  });

  it('секунды не теряются на границе', () => {
    const spans = splitSpans({
      tariffs: [day, evening],
      place,
      timeZone: TZ,
      from: local('2026-12-14T17:40:30'),
      to: local('2026-12-14T18:10:30'),
    });
    expect(spans[0].minutes).toBeCloseTo(19.5, 5);
    expect(spans[1].minutes).toBeCloseTo(10.5, 5);
  });
});

describe('время стола: счёт', () => {
  const day = tariff({ id: 'day', name: 'День', pricePerHour: 60, minMinutes: 30, roundingMinutes: 15 });

  const spansOf = (from: string, to: string, tariffs = [day]) =>
    splitSpans({ tariffs, place, timeZone: TZ, from: local(from), to: local(to) });

  it('минималка: десять минут игры — счёт за полчаса', () => {
    const bill = billSession({
      spans: spansOf('2026-12-14T15:00:00', '2026-12-14T15:10:00'),
      minMinutes: 30,
      roundingMinutes: 15,
    });
    expect(bill.minutesPlayed).toBe(10);
    expect(bill.minutesBilled).toBe(30);
    expect(bill.amount.toFixed(2)).toBe('30.00');
  });

  it('округление вверх по шагу', () => {
    const bill = billSession({
      spans: spansOf('2026-12-14T15:00:00', '2026-12-14T16:01:00'),
      minMinutes: 0,
      roundingMinutes: 15,
    });
    expect(bill.minutesPlayed).toBe(61);
    expect(bill.minutesBilled).toBe(75);
    expect(bill.amount.toFixed(2)).toBe('75.00');
  });

  it('добавленные округлением минуты идут по цене конца игры', () => {
    const evening = tariff({ id: 'eve', name: 'Вечер', fromMinute: 18 * 60, toMinute: 24 * 60, pricePerHour: 120 });
    const cheapDay = tariff({ id: 'day', name: 'День', fromMinute: 0, toMinute: 18 * 60, pricePerHour: 60 });
    const bill = billSession({
      spans: spansOf('2026-12-14T17:30:00', '2026-12-14T18:01:00', [cheapDay, evening]),
      minMinutes: 0,
      roundingMinutes: 30,
    });
    // 30 мин дня + 1 минута вечера → до 60 добирает вечер, по 120 за час.
    expect(bill.minutesBilled).toBe(60);
    expect(bill.spans.map((s) => s.minutes)).toEqual([30, 30]);
    expect(bill.amount.toFixed(2)).toBe('90.00');
  });

  it('шаг в одну минуту — счёт ровно за сыгранное', () => {
    const bill = billSession({
      spans: spansOf('2026-12-14T15:00:00', '2026-12-14T16:40:00'),
      minMinutes: 0,
      roundingMinutes: 1,
    });
    expect(bill.minutesBilled).toBe(100);
    expect(bill.amount.toFixed(2)).toBe('100.00');
  });

  it('пустой сеанс ничего не стоит', () => {
    const bill = billSession({ spans: [], minMinutes: 60, roundingMinutes: 15 });
    expect(bill.minutesBilled).toBe(0);
    expect(bill.amount.toFixed(2)).toBe('0.00');
  });

  it('ceilTo и человеческое время', () => {
    expect(ceilTo(61, 15)).toBe(75);
    expect(ceilTo(60, 15)).toBe(60);
    expect(ceilTo(1, 60)).toBe(60);
    expect(humanMinutes(100)).toBe('1 ч 40 мин');
    expect(humanMinutes(60)).toBe('1 ч');
    expect(humanMinutes(45)).toBe('45 мин');
  });
});

describe('размеченный зал: правило на зал — только бильярдным столам', () => {
  // Расул, 16 дек 2026: два тарифа на весь бильярд, VIP и Default. Правило
  // вешается на зал, а в зале стоят и обычные столики — время за ужином им
  // считать нечего.
  const hall = tariff({ id: 'hall', hallId: 'h1', pricePerHour: 40 });
  const branch = tariff({ id: 'branch', pricePerHour: 25 });
  const at = local('2026-12-14T15:00:00');

  it('бильярдный стол размеченного зала берёт правило зала', () => {
    const place = { tableId: 't1', hallId: 'h1', timeOnly: true, hallHasTimeOnly: true };
    expect(tariffAt([hall, branch], at, place, TZ)?.id).toBe('hall');
  });

  it('обычный столик того же зала времени не продаёт', () => {
    const place = { tableId: 't2', hallId: 'h1', timeOnly: false, hallHasTimeOnly: true };
    expect(tariffAt([hall, branch], at, place, TZ)).toBeNull();
  });

  it('филиальное правило до обычного столика тоже не достаёт', () => {
    const place = { tableId: 't2', hallId: 'h1', timeOnly: false, hallHasTimeOnly: true };
    expect(tariffAt([branch], at, place, TZ)).toBeNull();
  });

  it('личное правило стола сильнее разметки: его повесили руками', () => {
    const own = tariff({ id: 'own', tableId: 't2', pricePerHour: 15 });
    const place = { tableId: 't2', hallId: 'h1', timeOnly: false, hallHasTimeOnly: true };
    expect(tariffAt([hall, own], at, place, TZ)?.id).toBe('own');
  });

  it('зал без разметки работает как раньше — правило на все столы', () => {
    const place = { tableId: 't2', hallId: 'h1', timeOnly: false, hallHasTimeOnly: false };
    expect(tariffAt([hall], at, place, TZ)?.id).toBe('hall');
  });
});

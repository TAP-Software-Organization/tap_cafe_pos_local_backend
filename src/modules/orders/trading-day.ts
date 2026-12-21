import dayjs from 'dayjs';
import timezone from 'dayjs/plugin/timezone';
import utc from 'dayjs/plugin/utc';

dayjs.extend(utc);
dayjs.extend(timezone);

/** Когда начался кассовый день, в который попадает `now`. */
export function tradingDayStart(now: Date, tz?: string | null, dayStartMinutes?: number | null): Date {
  const shift = dayStartMinutes ?? 0;
  return dayjs(now)
    .subtract(shift, 'minute')
    .tz(tz || 'Asia/Ashgabat')
    .startOf('day')
    .add(shift, 'minute')
    .toDate();
}

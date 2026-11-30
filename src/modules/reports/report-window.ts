import dayjs from 'dayjs';
import timezonePlugin from 'dayjs/plugin/timezone';
import utcPlugin from 'dayjs/plugin/utc';

import { ReportPeriod } from './dto/report-query.dto';

dayjs.extend(utcPlugin);
dayjs.extend(timezonePlugin);

/// The window a report covers, in the branch's own clock.
///
/// A day starts at midnight rather than at the shift, because a manager
/// comparing Tuesday to Wednesday is not thinking in shifts.
///
/// Which midnight is the whole point. This used to be built from
/// `now.getFullYear(), now.getMonth(), now.getDate()`, which is the clock of
/// whatever machine happens to run the process — right by luck on a box
/// standing in the cafe, wrong on anything set to UTC, and wrong for a branch
/// in another zone than the box. The cafe's own timezone is a column on the
/// branch; it is asked for here rather than assumed.
export function windowFor(
  period: ReportPeriod,
  timezone: string,
  now = new Date(),
): { from: Date; to: Date } {
  // Everything there has ever been. How far back that actually reaches is a
  // question for the orders table, which the caller answers; from here it is
  // the beginning of time, so a window built without that lookup still holds
  // every row rather than quietly cutting the early ones off.
  if (period === 'all') return { from: new Date(0), to: now };

  const days = period === 'week' ? 6 : period === 'month' ? 29 : 0;
  // Step back first and find midnight after, not the other way round.
  // Subtracting days moves the instant in fixed 24-hour hops, so a window
  // reaching across the night a zone changes its clocks landed an hour off
  // midnight — an hour of the earliest day in the report, in or out depending
  // on which way the clocks went. Taking the start of the day it lands on
  // makes the answer a calendar one, which is what a manager means by "the
  // last seven days".
  const from = dayjs(now).tz(timezone).subtract(days, 'day').startOf('day');
  // The window ends at this instant: a report cannot cover an hour that has
  // not happened.
  return { from: from.toDate(), to: now };
}

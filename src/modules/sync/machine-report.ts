import { cpus, freemem, release, totalmem, uptime } from 'os';
import { monitorEventLoopDelay } from 'perf_hooks';

/**
 * Что за компьютер под боксом и тяжело ли ему (19 дек 2026).
 *
 * В Hasyl Köz Döner касса и бокс стоят на одном старом компьютере, он
 * тормозит, а подойти к нему некому. Раньше об этом можно было только гадать;
 * теперь бокс раз в две минуты говорит вместе с обычным отчётом о синке:
 * процессор, память, загрузку и насколько отстаёт сам бокс.
 *
 * Только железо и цифры. Что на этом компьютере открыто — не наше дело.
 */
export interface MachineReport {
  cpu: string | null;
  cores: number;
  /** Занятость процессора всей машины с прошлого отчёта, %. Первый раз — null. */
  cpuBusyPct: number | null;
  memTotalMb: number;
  memFreeMb: number;
  /** Память самого бокса. */
  boxMemMb: number;
  /** На сколько опаздывал бокс в 99 случаях из ста, мс. */
  lagP99Ms: number | null;
  os: string;
  uptimeH: number;
}

type Times = { idle: number; total: number };

export function cpuTimes(list: { times: Record<string, number> }[]): Times {
  return list.reduce(
    (acc, c) => ({
      idle: acc.idle + c.times.idle,
      total: acc.total + Object.values(c.times).reduce((a, b) => a + b, 0),
    }),
    { idle: 0, total: 0 },
  );
}

export function busyPct(prev: Times | null, now: Times): number | null {
  const total = prev ? now.total - prev.total : 0;
  if (!prev || total <= 0) return null;
  return Math.max(0, Math.min(100, Math.round((1 - (now.idle - prev.idle) / total) * 100)));
}

const mb = (bytes: number) => Math.round(bytes / 1024 / 1024);

export class MachineProbe {
  private prev: Times | null = null;
  private lag?: ReturnType<typeof monitorEventLoopDelay>;

  report(): MachineReport {
    const list = cpus();
    const now = cpuTimes(list);
    const cpuBusyPct = busyPct(this.prev, now);
    this.prev = now;

    let lagP99Ms: number | null = null;
    if (this.lag) {
      const p99 = this.lag.percentile(99) / 1e6;
      lagP99Ms = Number.isFinite(p99) ? Math.round(p99) : null;
      this.lag.reset();
    } else {
      this.lag = monitorEventLoopDelay({ resolution: 50 });
      this.lag.enable();
    }

    return {
      cpu: list[0]?.model?.trim() || null,
      cores: list.length,
      cpuBusyPct,
      memTotalMb: mb(totalmem()),
      memFreeMb: mb(freemem()),
      boxMemMb: mb(process.memoryUsage().rss),
      lagP99Ms,
      os: `${process.platform} ${release()}`,
      uptimeH: Math.round(uptime() / 3600),
    };
  }

  stop(): void {
    this.lag?.disable();
    this.lag = undefined;
  }
}

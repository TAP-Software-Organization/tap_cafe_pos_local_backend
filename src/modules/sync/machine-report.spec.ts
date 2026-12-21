import { MachineProbe, busyPct, cpuTimes } from './machine-report';

describe('отчёт о компьютере бокса', () => {
  const core = (idle: number, user: number) => ({ times: { idle, user, sys: 0, nice: 0, irq: 0 } });

  it('занятость — разница между двумя отчётами, а не с включения машины', () => {
    const before = cpuTimes([core(1000, 9000), core(1000, 9000)]);
    const after = cpuTimes([core(1075, 9025), core(1075, 9025)]);
    expect(busyPct(before, after)).toBe(25);
  });

  it('первый отчёт сравнить не с чем', () => {
    expect(busyPct(null, { idle: 1, total: 2 })).toBeNull();
    expect(busyPct({ idle: 1, total: 2 }, { idle: 1, total: 2 })).toBeNull();
  });

  it('собирается на любой машине и второй раз знает загрузку', async () => {
    const probe = new MachineProbe();
    const first = probe.report();
    expect(first.cores).toBeGreaterThan(0);
    expect(first.memTotalMb).toBeGreaterThan(first.memFreeMb);
    expect(first.cpuBusyPct).toBeNull();
    await new Promise((r) => setTimeout(r, 250));
    expect(probe.report().cpuBusyPct).not.toBeUndefined();
    probe.stop();
  });
});

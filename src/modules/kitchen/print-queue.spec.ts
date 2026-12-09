import { AutoPrintService } from './auto-print.service';
import { KitchenService } from './kitchen.service';

/**
 * Lounge, 10 Dec 2026: the network went down for a long while, and when it
 * came back the kitchen still had no tickets. An order ticket was given up
 * after three tries; a cancellation, a change, a move or a serve slip was
 * tried once. Both now wait for the printer.
 */
type Job = { stationId: string; label: string };
type Queue = {
  printOrQueue: (st: unknown, ticket: string, label: string) => Promise<{ success: boolean; queued?: boolean }>;
  printTo: (st: unknown, ticket: string) => Promise<{ success: boolean; error?: string }>;
  drainPaper: () => Promise<number>;
  queuedPaper: () => Job[];
  onModuleDestroy: () => void;
};

describe('paper queue for side tickets', () => {
  const station = { id: 'st-1', name: 'Grill', printerIp: '10.0.0.9', printerPort: 9100, printerModel: 'xprinter' };
  let svc: Queue;
  let printed: string[];
  let printerUp: boolean;

  beforeEach(() => {
    jest.useFakeTimers();
    const prisma = { kitchenStation: { findUnique: jest.fn(async () => station) } };
    svc = new KitchenService(prisma as never, {} as never) as never as Queue;
    printed = [];
    printerUp = false;
    jest.spyOn(svc, 'printTo').mockImplementation(async (_st, ticket) => {
      if (!printerUp) return { success: false, error: 'ECONNREFUSED' };
      printed.push(ticket);
      return { success: true };
    });
  });
  afterEach(() => {
    svc.onModuleDestroy();
    jest.useRealTimers();
  });

  it('keeps a ticket that did not print and prints it, in order, once the printer answers', async () => {
    expect(await svc.printOrQueue(station, 'CANCEL #12', 'cancel')).toMatchObject({ success: false, queued: true });
    // A later ticket for the same station does not overtake the waiting one.
    printerUp = true;
    expect(await svc.printOrQueue(station, 'CHANGE #12', 'change')).toMatchObject({ queued: true });
    expect(printed).toEqual([]);
    expect(svc.queuedPaper().map((j) => j.label)).toEqual(['cancel', 'change']);

    expect(await svc.drainPaper()).toBe(2);
    expect(printed).toEqual(['CANCEL #12', 'CHANGE #12']);
    expect(svc.queuedPaper()).toEqual([]);
  });

  it('stays queued while the printer is still down', async () => {
    await svc.printOrQueue(station, 'MOVE #3', 'move');
    expect(await svc.drainPaper()).toBe(0);
    expect(svc.queuedPaper()).toHaveLength(1);
  });

  it('drops a ticket that waited longer than a shift', async () => {
    await svc.printOrQueue(station, 'OLD', 'old');
    jest.setSystemTime(Date.now() + 7 * 3_600_000);
    printerUp = true;
    expect(await svc.drainPaper()).toBe(0);
    expect(printed).toEqual([]);
    expect(svc.queuedPaper()).toEqual([]);
  });

  it('prints at once when nothing waits and the printer is up', async () => {
    printerUp = true;
    expect(await svc.printOrQueue(station, 'SERVE #4', 'serve')).toMatchObject({ success: true });
    expect(svc.queuedPaper()).toEqual([]);
  });
});

describe('order tickets are never given up on', () => {
  type Retry = {
    handleFailure: (orderId: string, n: number) => Promise<void>;
    alertStaff: (orderId: string, n: number) => Promise<void>;
    onModuleDestroy: () => void;
  };
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('tells the till once after three tries, and keeps a retry scheduled after that', async () => {
    const svc = new AutoPrintService({} as never, {} as never, {} as never, {} as never) as never as Retry;
    const alert = jest.spyOn(svc, 'alertStaff').mockResolvedValue(undefined);
    for (let i = 0; i < 3; i++) await svc.handleFailure('o-1', 7);
    expect(alert).not.toHaveBeenCalled();
    await svc.handleFailure('o-1', 7);
    expect(alert).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(1);
    await svc.handleFailure('o-1', 7);
    await svc.handleFailure('o-1', 7);
    expect(alert).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(1);
    svc.onModuleDestroy();
  });
});

import { AutoPrintService } from './auto-print.service';

/**
 * The service stops its clocks when the application it belongs to closes.
 *
 * `unref()` only lets the process exit; it does not stop a timer while the
 * process is alive, and neither does closing the app. A sweeper left running
 * went on reading the database every two minutes through the Prisma client of
 * an application nobody was using — and, finding orders whose ticket had not
 * gone out, printed them.
 *
 * In the cafe that was invisible: a box runs one application until it is
 * restarted. In a test run it is one application after another in a single
 * process, and the sweeper of a closed one reached into whichever suite was
 * running two minutes later, marked its orders printed, and failed it on
 * something that had nothing to do with printing. That is what the flake in
 * the e2e suite turned out to be.
 */
describe('auto-print stops when the app closes', () => {
  const service = () =>
    new AutoPrintService({} as never, {} as never, {} as never, {} as never);

  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('leaves no timer behind', () => {
    const svc = service();
    svc.onModuleInit();
    expect(jest.getTimerCount()).toBe(1);

    svc.onModuleDestroy();

    expect(jest.getTimerCount()).toBe(0);
  });

  it('never sweeps again after it is destroyed', () => {
    const svc = service();
    const sweep = jest.spyOn(svc as never as { sweep: () => Promise<void> }, 'sweep');
    svc.onModuleInit();
    svc.onModuleDestroy();

    // Well past the two minutes between sweeps.
    jest.advanceTimersByTime(10 * 60 * 1000);

    expect(sweep).not.toHaveBeenCalled();
  });

  it('drops the quiet-period timers of orders still waiting', () => {
    // A ticket half-way through its pause belongs to the application that
    // scheduled it. Firing after that application is gone prints through a
    // closed client, which fails where nobody is listening.
    const svc = service();
    svc.onModuleInit();
    svc.schedule('order-1');
    svc.schedule('order-2');
    expect(jest.getTimerCount()).toBeGreaterThan(1);

    svc.onModuleDestroy();

    expect(jest.getTimerCount()).toBe(0);
  });
});

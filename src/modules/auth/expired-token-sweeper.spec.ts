import { ExpiredTokenSweeper } from './expired-token-sweeper.service';

/// Just enough Prisma to see what the sweeper asks for.
function prismaStub(result: { count: number } | Error) {
  const calls: any[] = [];
  return {
    calls,
    prisma: {
      refreshToken: {
        deleteMany: (args: any) => {
          calls.push(args);
          return result instanceof Error ? Promise.reject(result) : Promise.resolve(result);
        },
      },
    } as any,
  };
}

describe('sweeping expired refresh tokens', () => {
  it('deletes the ones already past their date, and nothing else', async () => {
    const { prisma, calls } = prismaStub({ count: 4 });
    const before = Date.now();

    const removed = await new ExpiredTokenSweeper(prisma).sweep();

    expect(removed).toBe(4);
    expect(calls).toHaveLength(1);
    const cutoff: Date = calls[0].where.expiresAt.lt;
    // A live token expires later than now, so "less than now" is the whole
    // rule: anything the login would still accept must survive this.
    expect(cutoff.getTime()).toBeGreaterThanOrEqual(before);
    expect(cutoff.getTime()).toBeLessThanOrEqual(Date.now());
  });

  it('a database that says no does not take the box down', async () => {
    const { prisma } = prismaStub(new Error('connection lost'));

    await expect(new ExpiredTokenSweeper(prisma).sweep()).resolves.toBe(0);
  });

  it('sweeps at boot and stops when the module goes', async () => {
    const { prisma, calls } = prismaStub({ count: 0 });
    const sweeper = new ExpiredTokenSweeper(prisma);

    sweeper.onModuleInit();
    // A till is power-cycled far more often than it runs for a whole day, so
    // the boot sweep is the one that actually does the work.
    await new Promise((r) => setImmediate(r));
    expect(calls).toHaveLength(1);

    sweeper.onModuleDestroy();
    expect((sweeper as any).timer).toBeNull();
  });
});

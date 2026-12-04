import { Prisma } from '@prisma/client';
import { isSerializationFailure, SyncedOrdersService } from './synced-orders.service';

const p2034 = () =>
  new Prisma.PrismaClientKnownRequestError('could not serialize access', {
    code: 'P2034',
    clientVersion: 'test',
  });

describe('closing a delivered order when another write got there at once', () => {
  const service = () =>
    new SyncedOrdersService({ onApplied: jest.fn(), guardApply: jest.fn() } as any, {} as any, {} as any, {} as any);

  it('knows a serialization failure when it sees one', () => {
    expect(isSerializationFailure(p2034())).toBe(true);
    expect(isSerializationFailure(new Error('could not serialize access due to concurrent update'))).toBe(
      true,
    );
    expect(isSerializationFailure(new Error('connection reset'))).toBe(false);
  });

  it('tries again after P2034', async () => {
    const s = service();
    const attempt = jest
      .spyOn(s as any, 'tryClose')
      .mockRejectedValueOnce(p2034())
      .mockResolvedValueOnce({ id: 'o1' });

    await expect(s.closeIfDelivered('o1')).resolves.toEqual({ id: 'o1' });
    expect(attempt).toHaveBeenCalledTimes(2);
  });

  it('gives up after three goes and leaves it to the reconcile', async () => {
    const s = service();
    const attempt = jest.spyOn(s as any, 'tryClose').mockRejectedValue(p2034());

    await expect(s.closeIfDelivered('o1')).rejects.toThrow();
    expect(attempt).toHaveBeenCalledTimes(3);
  });

  it('does not retry anything else', async () => {
    const s = service();
    const attempt = jest.spyOn(s as any, 'tryClose').mockRejectedValue(new Error('boom'));

    await expect(s.closeIfDelivered('o1')).rejects.toThrow('boom');
    expect(attempt).toHaveBeenCalledTimes(1);
  });
});

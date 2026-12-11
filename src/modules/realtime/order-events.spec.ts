import { changedItem } from './order-events.service';

/// A waiter with a Russian phone was told "Cappuccino is ready": the event
/// carried the English snapshot and nothing else.
describe('naming the dish an event is about', () => {
  it('carries every language the order captured', () => {
    expect(
      changedItem({
        nameSnapshot: 'Cappuccino',
        nameRuSnapshot: 'Капучино',
        nameTmSnapshot: 'Kapuçino',
      }),
    ).toEqual({
      changedItemName: 'Cappuccino',
      changedItemNameRu: 'Капучино',
      changedItemNameTm: 'Kapuçino',
    });
  });

  it('keeps the English name where it always was', () => {
    // Clients that already read `changedItemName` must not have to change.
    const named = changedItem({ nameSnapshot: 'Cappuccino' });

    expect(named.changedItemName).toBe('Cappuccino');
    expect(named.changedItemNameRu).toBeNull();
    expect(named.changedItemNameTm).toBeNull();
  });
});

import { OrderEventsService } from './order-events.service';

/// Расул, 11 Dec 2026: «с собой» или доставку пробили с планшета за столом —
/// узнать должны и официанты, а не одна касса.
describe('a takeaway ordered from a table tablet', () => {
  function build(assigned: string[]) {
    const sent: string[][] = [];
    const prisma = {
      waiterTableAssignment: {
        findMany: jest.fn(async ({ where }: any) =>
          where.OR[0].tableId === 't4' ? assigned.map((waiterId) => ({ waiterId })) : [],
        ),
      },
      userRole: {
        findMany: jest.fn(async ({ where }: any) =>
          where.role.name === 'WAITER' ? [{ userId: 'w-floor' }] : [{ userId: 'cashier' }],
        ),
      },
    };
    const realtime = { notifyUsers: (ids: string[]) => sent.push(ids) };
    const svc = new OrderEventsService(prisma as any, realtime as any);
    jest.spyOn(svc, 'tableLessCounts').mockResolvedValue({} as any);
    return { svc, sent };
  }

  it('reaches the waiter of that table', async () => {
    const { svc, sent } = build(['w4']);
    await svc.orderChanged(
      { branchId: 'b', tableId: null, fromTableId: 't4' },
      'NEW_ORDER_PENDING',
      {},
    );
    expect(sent[0]).toEqual(expect.arrayContaining(['w4', 'cashier']));
    expect(sent[0]).not.toContain('w-floor');
  });

  it('reaches every waiter when nobody holds the table', async () => {
    const { svc, sent } = build([]);
    await svc.orderChanged(
      { branchId: 'b', tableId: null, fromTableId: 't4' },
      'NEW_ORDER_PENDING',
      {},
    );
    expect(sent[0]).toEqual(expect.arrayContaining(['w-floor', 'cashier']));
  });

  it('leaves an ordinary takeaway to the till', async () => {
    const { svc, sent } = build(['w4']);
    await svc.orderChanged({ branchId: 'b', tableId: null }, 'NEW_ORDER_PENDING', {});
    expect(sent[0]).toEqual(['cashier']);
  });
});

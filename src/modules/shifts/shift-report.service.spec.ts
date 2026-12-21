import { Prisma } from '@prisma/client';
import { ShiftReportService } from './shift-report.service';

/// Строки продаж без базы: куда попадает каждая услуга счёта.
describe('ShiftReportService.sales', () => {
  const D = (v: number) => new Prisma.Decimal(v);
  const shift = {
    id: 's1',
    branchId: 'b1',
    openedAt: new Date('2026-12-18T05:00:00Z'),
    closedAt: new Date('2026-12-19T04:54:00Z'),
  } as never;

  type Charge = {
    total: Prisma.Decimal;
    tableSessionId: string | null;
    direction: string;
    atCost: boolean;
  };

  function fakeDb(
    charges: Charge[],
    subtotal = 0,
    total = 0,
    voided?: { count: number; total: number },
    cancelledDishes?: number,
  ) {
    let grouped = 0;
    const withShift = <T>(rows: T[]) => rows.map((row) => ({ ...row, order: { shiftId: 's1' } }));
    return {
      order: {
        groupBy: jest.fn(async () => {
          // Первый вызов — закрытые заказы, второй — отменённые.
          return grouped++ === 0
            ? [
                {
                  shiftId: 's1',
                  _count: { _all: 1 },
                  _sum: {
                    subtotal: D(subtotal),
                    discountTotal: D(0),
                    taxTotal: D(0),
                    deliveryFee: D(0),
                    bookingFee: D(0),
                    total: D(total),
                  },
                },
              ]
            : [{ shiftId: 's1', _count: { _all: 0 }, _sum: { total: null } }];
        }),
      },
      orderServiceCharge: { findMany: jest.fn(async () => withShift(charges)) },
      orderItem: {
        // Первый вызов — порции в отменённых заказах, второй — блюда, снятые
        // с живых счетов. Порядок тот же, в каком их просит salesFor().
        findMany: jest
          .fn()
          .mockResolvedValueOnce(
            cancelledDishes == null ? [] : withShift([{ quantity: D(cancelledDishes) }]),
          )
          .mockResolvedValue(
            voided == null
              ? []
              : withShift([{ quantity: D(voided.count), totalPrice: D(voided.total) }]),
          ),
      },
      debt: { findMany: jest.fn(async () => []) },
    } as never;
  }

  const service = (db: never) =>
    new ShiftReportService(db, { } as never);

  const charge = (o: {
    total: number;
    tableSessionId?: string | null;
    direction?: string;
    atCost?: boolean;
  }): Charge => ({
    total: D(o.total),
    tableSessionId: o.tableSessionId ?? null,
    direction: o.direction ?? 'CHARGE',
    atCost: o.atCost ?? false,
  });

  it('время стола, оплаченное ушедшим гостем, вычитается из времени, а не из скидок', async () => {
    // Компания на бильярде разошлась порознь: время осталось в общем счёте
    // целиком и попало долями в счета ушедших. Без вычета оно посчиталось бы
    // дважды, а в скидках висела бы сумма, которую никому не скинули.
    const db = fakeDb(
      [
        charge({ total: 274.67, tableSessionId: 't1' }),
        charge({ total: 219.74, tableSessionId: 't1', direction: 'DISCOUNT' }),
      ],
      0,
      54.93,
    );

    const sales = await service(db).sales(shift);

    expect(sales.tableTime).toBe('54.93');
    expect(sales.discounts).toBe('0.00');
  });

  it('скидка из справочника остаётся скидкой, даже когда в счёте одно время', async () => {
    // Счёт №73 у «Алтына»: 31 минута на 20.67 и скидка 40%. Сеанса такая
    // скидка не знает, поэтому её нельзя спутать с долей ушедшего гостя.
    const db = fakeDb(
      [
        charge({ total: 20.67, tableSessionId: 't1' }),
        charge({ total: 8.27, direction: 'DISCOUNT' }),
      ],
      0,
      12.4,
    );

    const sales = await service(db).sales(shift);

    expect(sales.tableTime).toBe('20.67');
    expect(sales.discounts).toBe('8.27');
  });

  it('строки отчёта складываются в напечатанную выручку', async () => {
    // Смена «Алтына» за 18 декабря целиком: блюда, время, обслуживание и
    // скидки должны сойтись с выручкой до копейки.
    const db = fakeDb(
      [
        charge({ total: 2243.7, tableSessionId: 't1' }),
        charge({ total: 241.74, tableSessionId: 't1', direction: 'DISCOUNT' }),
        charge({ total: 515.1 }),
        charge({ total: 376.14, direction: 'DISCOUNT' }),
      ],
      3574,
      5714.92,
    );

    const sales = await service(db).sales(shift);

    expect(sales.tableTime).toBe('2001.96');
    expect(sales.discounts).toBe('376.14');
    const lines =
      Number(sales.dishes) +
      Number(sales.tableTime) +
      Number(sales.serviceCharges) -
      Number(sales.discounts);
    expect(lines.toFixed(2)).toBe(sales.revenue);
  });

  it('снятые со счёта блюда считаются порциями и деньгами', async () => {
    // Расул, 19 дек 2026: у «Алтына» за 18 декабря сняли девять порций на
    // 357 манат, и в чеке этого не было нигде — ни в отменённых заказах
    // (их не было вовсе), ни в скидках.
    const db = fakeDb([], 3574, 5714.92, { count: 9, total: 357 });

    const sales = await service(db).sales(shift);

    expect(sales.voidedItemsCount).toBe(9);
    expect(sales.voidedItemsTotal).toBe('357.00');
  });

  it('смена без снятых блюд даёт по ним нули', async () => {
    const sales = await service(fakeDb([])).sales(shift);

    expect(sales.voidedItemsCount).toBe(0);
    expect(sales.voidedItemsTotal).toBe('0.00');
  });

  it('в отменённых заказах считаются порции, а не только деньги', async () => {
    // Расул, 19 дек 2026: отменили два заказа на пять блюд и сняли три блюда
    // с живого счёта. Еды пропало на восемь порций, и чек, который знает
    // только о трёх, отвечает на этот вопрос неправдой.
    const db = fakeDb([], 0, 0, { count: 3, total: 357 }, 5);

    const sales = await service(db).sales(shift);

    expect(sales.cancelledItemsCount).toBe(5);
    expect(sales.voidedItemsCount).toBe(3);
  });
});
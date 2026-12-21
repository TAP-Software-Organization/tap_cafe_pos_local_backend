import { MenuService } from '../menu/menu.service';
import { PublicController } from './public.controller';

/**
 * #170, ревью P1: касса читает тот же /public/menu/catalog, что планшет, и
 * сохраняет блюдо по тому, что прочла. Время с запасом не должно уйти
 * обратно в блюдо — ни у новой кассы (она шлёт заголовок и видит как есть),
 * ни у старой (она запаса не знает, и бокс узнаёт его сам).
 */
describe('delay percent and the cashier dish editor (#170)', () => {
  const ctx = { userId: 'u1', tenantId: 't1', branchId: 'b1', roleId: 'r1' };

  function box(stored: number, delay: number) {
    const dish = { id: 'd1', branchId: 'b1', kitchenStationId: 's1', prepMinutes: stored };
    const prisma: any = {
      dish: {
        findUnique: jest.fn(async () => ({ ...dish })),
        update: jest.fn(async ({ data }: any) => {
          if (data.prepMinutes !== undefined) dish.prepMinutes = data.prepMinutes;
          return { ...dish };
        }),
      },
      dishKitchenStation: { findMany: jest.fn(async () => []) },
      branch: { findUnique: jest.fn(async () => ({ delayPercent: delay })) },
    };
    const menu = new MenuService(prisma, {} as any, {} as any, {} as any);
    jest.spyOn(menu as any, 'oneDishResponse').mockImplementation(async (_b: any, d: any) => d);
    jest.spyOn(menu, 'getCatalog').mockImplementation(async () => ({ dishes: [{ ...dish }] }) as any);
    const controller = new PublicController(
      prisma,
      { context: async () => ctx } as any,
      menu,
      {} as any,
      {} as any,
      {} as any,
    );
    return { dish, menu, controller };
  }

  it('the tablet sees the padded time, the cashier the stored one', async () => {
    const { controller } = box(20, 50);
    expect(((await controller.getCatalog()) as any).dishes[0].prepMinutes).toBe(30);
    expect(((await controller.getCatalog('cashier')) as any).dishes[0].prepMinutes).toBe(20);
  });

  it('a new cashier saving what it read leaves 20 as 20', async () => {
    const { dish, menu, controller } = box(20, 50);
    for (let i = 0; i < 3; i++) {
      const read = ((await controller.getCatalog('cashier')) as any).dishes[0].prepMinutes;
      await menu.updateDish(ctx, 'd1', { prepMinutes: read } as any, { staffClient: true });
    }
    expect(dish.prepMinutes).toBe(20);
  });

  it('an old cashier saving the padded time it read leaves 20 as 20', async () => {
    const { dish, menu, controller } = box(20, 50);
    for (let i = 0; i < 3; i++) {
      const read = ((await controller.getCatalog()) as any).dishes[0].prepMinutes; // 30
      await menu.updateDish(ctx, 'd1', { prepMinutes: read } as any);
    }
    expect(dish.prepMinutes).toBe(20);
  });

  it('a real change still goes through', async () => {
    const { dish, menu } = box(20, 50);
    await menu.updateDish(ctx, 'd1', { prepMinutes: 25 } as any);
    expect(dish.prepMinutes).toBe(25);
    await menu.updateDish(ctx, 'd1', { prepMinutes: 40 } as any, { staffClient: true });
    expect(dish.prepMinutes).toBe(40);
  });
});

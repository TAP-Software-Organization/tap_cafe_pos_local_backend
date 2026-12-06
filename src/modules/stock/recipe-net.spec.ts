import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { resolveNet, wasteOf, yieldOf } from './recipe-net';
import { StockCatalogService } from './stock-catalog.service';

/**
 * Брутто, нетто и отход в техкарте (6 дек 2026): нетто хранится, отход
 * считается, склад и себестоимость остаются на брутто.
 */
const dec = (n: number | string) => new Prisma.Decimal(n);

describe('net and waste on a tech card line', () => {
  describe('what net a line is saved with', () => {
    it('takes the net the cook typed', () => {
      expect(resolveNet({ productId: 'p', grossQty: 200, netQty: 150 }, undefined, null)!.toNumber()).toBe(150);
    });

    it('refuses a net bigger than the gross', () => {
      expect(() => resolveNet({ productId: 'p', grossQty: 100, netQty: 120 }, undefined, null)).toThrow(
        BadRequestException,
      );
    });

    it('allows net equal to gross — nothing trimmed', () => {
      expect(resolveNet({ productId: 'p', grossQty: 100, netQty: 100 }, undefined, null)!.toNumber()).toBe(100);
    });

    it('clears the net when told null, whatever the product usually loses', () => {
      expect(resolveNet({ productId: 'p', grossQty: 100, netQty: null }, { grossQty: 100, netQty: 80 }, 25)).toBeNull();
    });

    it('keeps the net an older client did not send, while the gross is the same', () => {
      expect(resolveNet({ productId: 'p', grossQty: 200 }, { grossQty: dec(200), netQty: dec(150) }, 10)!.toNumber()).toBe(150);
    });

    it('fills the product’s typical waste in when the gross changed', () => {
      expect(resolveNet({ productId: 'p', grossQty: 400 }, { grossQty: dec(200), netQty: dec(150) }, 25)!.toNumber()).toBe(300);
    });

    it('fills the typical waste into a brand new line', () => {
      expect(resolveNet({ productId: 'p', grossQty: 1000 }, undefined, dec(12.5))!.toNumber()).toBe(875);
    });

    it('leaves the net empty when nothing says what is lost', () => {
      expect(resolveNet({ productId: 'p', grossQty: 1000 }, undefined, null)).toBeNull();
      expect(resolveNet({ productId: 'p', grossQty: 1000 }, undefined, 0)).toBeNull();
    });
  });

  describe('what the card shows', () => {
    it('counts waste from gross and net', () => {
      expect(wasteOf({ grossQty: 200, netQty: 150 })).toBe(25);
      expect(wasteOf({ grossQty: 3, netQty: 2 })).toBe(33.3);
    });

    it('shows no waste when no net was given', () => {
      expect(wasteOf({ grossQty: 200, netQty: null })).toBeNull();
      expect(wasteOf({ grossQty: 0, netQty: 0 })).toBeNull();
    });

    it('yields the net, or the gross when there is no net', () => {
      expect(yieldOf({ grossQty: 200, netQty: 150 }).toNumber()).toBe(150);
      expect(yieldOf({ grossQty: 200, netQty: null }).toNumber()).toBe(200);
    });
  });

  describe('saving and reading a card', () => {
    const POTATO = 'potato';
    const MEAT = 'meat';
    const EGG = 'egg';

    const build = (stored: any[]) => {
      const products = [
        { id: POTATO, nameEn: 'Potato', baseUnit: 'G', wastePercent: dec(25) },
        { id: MEAT, nameEn: 'Meat', baseUnit: 'G', wastePercent: null },
        { id: EGG, nameEn: 'Egg', baseUnit: 'PCS', wastePercent: null },
      ];
      const tx: any = {
        stockRecipeLine: {
          findMany: jest.fn(async () => stored.map((l) => ({ ...l }))),
          deleteMany: jest.fn(async () => {
            stored.length = 0;
          }),
          create: jest.fn(async ({ data }: any) => {
            stored.push({ ...data, createdAt: new Date() });
          }),
        },
        stockProduct: {
          findMany: jest.fn(async ({ where }: any) => products.filter((p) => where.id.in.includes(p.id))),
          count: jest.fn(async ({ where }: any) => products.filter((p) => where.id.in.includes(p.id)).length),
          findFirst: jest.fn(async () => null),
        },
      };
      const prisma: any = {
        ...tx,
        $transaction: jest.fn(async (fn: any) => fn(tx)),
        supplyInvoiceLine: { findMany: jest.fn(async () => []) },
        stockMovement: { findMany: jest.fn(async () => []), groupBy: jest.fn(async () => []) },
      };
      const availability: any = { invalidate: jest.fn() };
      const service = new StockCatalogService(prisma, availability);
      // Себестоимость — 1 манат за грамм картофеля и 2 за грамм мяса.
      jest.spyOn(service as any, 'averageCosts').mockResolvedValue(
        new Map([
          [POTATO, dec(1)],
          [MEAT, dec(2)],
        ]),
      );
      return { service, stored };
    };

    it('stores net, fills typical waste, and still costs the dish by gross', async () => {
      const { service, stored } = build([]);
      const card = await service.setRecipe('b1', {
        ownerKind: 'DISH' as any,
        ownerId: 'plov',
        lines: [
          { productId: POTATO, grossQty: 200 },
          { productId: MEAT, grossQty: 100, netQty: 80 },
          { productId: EGG, grossQty: 2 },
        ],
      });

      const byProduct = new Map(stored.map((l) => [l.productId, l]));
      expect(byProduct.get(POTATO).grossQty).toBe(200);
      expect(Number(byProduct.get(POTATO).netQty)).toBe(150);
      expect(Number(byProduct.get(MEAT).netQty)).toBe(80);
      expect(byProduct.get(EGG).netQty).toBeNull();

      // Cost is gross × price: 200 × 1 + 100 × 2, not the net.
      expect(Number(card.cost)).toBe(400);
      expect(Number(card.yield.grams)).toBe(230);
      expect(Number(card.yield.pieces)).toBe(2);
      const meat = card.lines.find((l: any) => l.productId === MEAT)!;
      expect(meat.wastePercent).toBe(20);
    });

    it('does not lose the net when a till saves the card with gross only', async () => {
      const stored = [
        { branchId: 'b1', ownerKind: 'DISH', ownerId: 'plov', productId: MEAT, grossQty: dec(100), netQty: dec(70) },
      ];
      const { service } = build(stored);
      await service.setRecipe('b1', {
        ownerKind: 'DISH' as any,
        ownerId: 'plov',
        lines: [{ productId: MEAT, grossQty: 100 }],
      });
      expect(Number(stored[0].netQty)).toBe(70);
    });

    it('refuses a card whose net is bigger than its gross, and keeps the old card', async () => {
      const stored = [
        { branchId: 'b1', ownerKind: 'DISH', ownerId: 'plov', productId: MEAT, grossQty: dec(100), netQty: null },
      ];
      const { service } = build(stored);
      await expect(
        service.setRecipe('b1', {
          ownerKind: 'DISH' as any,
          ownerId: 'plov',
          lines: [{ productId: MEAT, grossQty: 100, netQty: 101 }],
        }),
      ).rejects.toThrow('Net cannot be more than gross');
      expect(stored).toHaveLength(1);
    });
  });
});

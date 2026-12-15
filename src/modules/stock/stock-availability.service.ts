import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { PrismaService } from '../../common/prisma/prisma.service';
import { RECIPE_ORDER_TYPES, appliesTo } from './recipe-order-types';

/**
 * What the kitchen can still make (card #115).
 *
 * Availability is not a flag somebody sets — it is an answer the ledger
 * gives: a dish can be sold while its tech card's products are still on the
 * shelf. Same shape of truth as average cost, which is value-in over
 * quantity-in and is never stored.
 *
 * Nothing here writes. `is_active` stays the cafe's own decision — the one
 * the menu switch writes — and the two never argue, because only one of them
 * is ever set by a person. When a delivery arrives the dish comes back by
 * itself: the ledger's answer changed, and nobody had to remember to switch
 * anything on.
 */

/** A dish is out when a product it needs is short of **one** portion: 100 g
 * of rice against a 250 g card is not «there is rice», it is «no plov». */
type Short = { dishes: Set<string>; extras: Set<string> };

const EMPTY: Short = { dishes: new Set(), extras: new Set() };

/**
 * How long an answer is reused. The catalogue is asked for on every menu
 * screen and every guest page, and the two aggregates behind it are not free.
 *
 * Short on purpose: a sale invalidates the cache directly, but a tech card
 * edited in the cloud arrives by sync without passing through this process,
 * and the window is how long that change takes to show.
 */
const TTL_MS = 5_000;

/**
 * Off unless the box's .env says `STOCK_AUTO_STOPLIST=on` (Rasul, 2 Dec 2026).
 *
 * Cafes keep their stock loosely — a delivery not entered, a tech card that
 * is a guess — and a dish greyed out on the till because the ledger thinks
 * the rice is gone stopped real sales. Until the counts are trusted the
 * ledger only reports; whether a dish is sold stays the cafe's switch.
 */
export const autoStoplistOn = (): boolean => (process.env.STOCK_AUTO_STOPLIST ?? '').toLowerCase() === 'on';

@Injectable()
export class StockAvailabilityService {
  private readonly cache = new Map<string, { at: number; short: Short }>();

  constructor(private readonly prisma: PrismaService) {}

  /** Forget what we knew about a branch — its stock just moved. */
  invalidate(branchId: string): void {
    this.cache.delete(branchId);
  }

  /**
   * Dishes and add-ons this branch cannot make right now.
   *
   * A dish with no tech card is never in the answer. In our system every
   * dish has one, so an empty card means the cafe has not filled it in yet —
   * and refusing to sell what nobody described would close a whole menu on
   * the day stock is switched on, which is a worse answer than letting it
   * through and showing it as missing in the admin (card #111).
   */
  async shortOfStock(branchId: string): Promise<Short> {
    if (!autoStoplistOn()) return EMPTY;
    const hit = this.cache.get(branchId);
    if (hit && Date.now() - hit.at < TTL_MS) return hit.short;

    const [balances, lines] = await Promise.all([
      this.prisma.stockMovement.groupBy({
        by: ['productId'],
        where: { branchId },
        _sum: { qtyDelta: true },
      }),
      this.prisma.stockRecipeLine.findMany({
        // A semi-finished good is checked as itself: a soup is out when the
        // broth is out, not when the bones are. Boiling a new pot is the
        // cook's job, not a conclusion the system may draw for them.
        where: { branchId, ownerKind: { in: ['DISH', 'EXTRA'] } },
        select: { ownerKind: true, ownerId: true, productId: true, grossQty: true, orderTypes: true },
      }),
    ]);

    const onHand = new Map<string, Prisma.Decimal>(
      balances.map((b) => [b.productId, b._sum.qtyDelta ?? new Prisma.Decimal(0)]),
    );

    // Out only when no kind of order can have it. With the pizza boxes gone
    // the pizza is still served in the hall, and this answer is one for the
    // whole menu — it does not know who is asking.
    const stopped = new Map<string, Set<string>>();
    const short: Short = { dishes: new Set(), extras: new Set() };
    for (const line of lines) {
      const have = onHand.get(line.productId) ?? new Prisma.Decimal(0);
      if (have.gte(line.grossQty)) continue;
      const key = `${line.ownerKind}:${line.ownerId}`;
      const types = stopped.get(key) ?? new Set<string>();
      for (const t of RECIPE_ORDER_TYPES) if (appliesTo(line, t)) types.add(t);
      stopped.set(key, types);
      if (types.size < RECIPE_ORDER_TYPES.length) continue;
      (line.ownerKind === 'EXTRA' ? short.extras : short.dishes).add(line.ownerId);
    }

    this.cache.set(branchId, { at: Date.now(), short });
    return short;
  }

  /** The answer for a branch with no stock kept at all. */
  static get none(): Short {
    return EMPTY;
  }
}

import { ForbiddenException, Injectable } from '@nestjs/common';

import { PrismaService } from '../../common/prisma/prisma.service';

/**
 * Which storage places a person may work (card #135).
 *
 * One rule, read in one place, so the box and the cloud cannot answer it
 * differently:
 *
 *   no rows for the user → every active place of their branch
 *   rows for the user    → exactly those places
 *
 * Empty means «everything», not «nothing», deliberately. Every cafe already
 * running has no rows here, and an upgrade must not shut a kitchen out of its
 * own store room; a tenant admin opts a branch into the stricter world by
 * naming someone's places, and only that person is narrowed.
 *
 * This is not `storage_places.responsibleUserId`. That says whose name is on
 * the stocktake — signing for a place and being allowed into it are two
 * different statements, and card #114 deliberately shipped only the first.
 */
@Injectable()
export class StockAccessService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * The places this user may see and move, or null when they may work them
   * all. Null rather than a list of every id: «no limit» and «these five»
   * read differently at every call site, and a query with no filter is also
   * the cheaper one.
   */
  async placesFor(userId: string, branchId: string): Promise<string[] | null> {
    // The grant is on the warehouse, not the shelf (card #138): a person is
    // put in charge of a store, and the shelves behind that door follow.
    const grants = await this.prisma.warehouseAccess.findMany({
      where: { userId, branchId },
      select: { warehouseId: true },
    });
    if (grants.length === 0) return null;
    const rows = await this.prisma.storagePlace.findMany({
      where: { branchId, warehouseId: { in: grants.map((g) => g.warehouseId) } },
      select: { id: true },
    });
    return rows.map((r) => r.id);
  }

  /** A Prisma filter for `storagePlaceId`, empty when the user may see all. */
  async placeFilter(
    userId: string,
    branchId: string,
  ): Promise<Record<string, never> | { storagePlaceId: { in: string[] } }> {
    const allowed = await this.placesFor(userId, branchId);
    return allowed === null ? {} : { storagePlaceId: { in: allowed } };
  }

  /**
   * Refuses a place this user does not hold.
   *
   * Checked on the server rather than only hidden in the picker: the till is
   * one caller of many, and a place id is a thing a request can carry whether
   * or not a screen offered it.
   */
  async assertMay(userId: string, branchId: string, ...placeIds: (string | null | undefined)[]) {
    const allowed = await this.placesFor(userId, branchId);
    if (allowed === null) return;
    for (const id of placeIds) {
      if (id && !allowed.includes(id)) {
        throw new ForbiddenException('That storage place is not yours to work');
      }
    }
  }
}

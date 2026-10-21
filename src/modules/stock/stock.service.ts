import { Injectable, NotFoundException } from '@nestjs/common';
import { $Enums, Prisma } from '@prisma/client';

import { PrismaService } from '../../common/prisma/prisma.service';
import { httpFail } from '../../common/utils/http-fail';
import type { RequestContext } from '../../common/types/request-context';
import { CreateProductionDto } from './dto/create-production.dto';
import { StockLedgerService } from './stock-ledger.service';

/// What the production screen asks for and what it posts back.
@Injectable()
export class StockService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly ledger: StockLedgerService,
  ) {}

  /**
   * The semi-finished goods this branch makes: a product with a recipe of its
   * own. The screen shows what one batch takes off the shelf, so the cook can
   * see it before pressing the button.
   */
  async producibles(branchId: string) {
    const lines = await this.prisma.stockRecipeLine.findMany({
      where: { branchId, ownerKind: 'PRODUCT' },
      select: { ownerId: true, productId: true, grossQty: true },
    });
    if (!lines.length) return [];

    const ids = [...new Set(lines.map((l) => l.ownerId))];
    const products = await this.prisma.stockProduct.findMany({
      where: { branchId, isActive: true, id: { in: [...ids, ...lines.map((l) => l.productId)] } },
      select: { id: true, nameEn: true, nameRu: true, nameTm: true, baseUnit: true, plannedYield: true },
    });
    const byId = new Map(products.map((p) => [p.id, p]));

    // Typed from the first push, not inferred as never[].
    const out: {
      id: string;
      nameEn: string;
      nameRu: string | null;
      nameTm: string | null;
      baseUnit: $Enums.StockUnit;
      plannedYield: Prisma.Decimal | null;
      onHand: Prisma.Decimal;
      recipe: {
        productId: string;
        name: string;
        nameRu: string | null;
        nameTm: string | null;
        unit: $Enums.StockUnit | null;
        grossQty: Prisma.Decimal;
      }[];
    }[] = [];
    for (const id of ids) {
      const product = byId.get(id);
      if (!product) continue;
      out.push({
        ...product,
        onHand: await this.ledger.balance(id),
        recipe: lines
          .filter((l) => l.ownerId === id)
          .map((l) => ({
            productId: l.productId,
            name: byId.get(l.productId)?.nameEn ?? '',
            nameRu: byId.get(l.productId)?.nameRu ?? null,
            nameTm: byId.get(l.productId)?.nameTm ?? null,
            unit: byId.get(l.productId)?.baseUnit ?? null,
            grossQty: l.grossQty,
          })),
      });
    }
    return out;
  }

  /** Record a batch. Everything lands together or not at all. */
  async produce(ctx: RequestContext, dto: CreateProductionDto) {
    const product = await this.prisma.stockProduct.findFirst({
      where: { id: dto.productId, branchId: ctx.branchId },
      select: { id: true, plannedYield: true },
    });
    if (!product) throw new NotFoundException('Product not found');

    const place = dto.storagePlaceId
      ? await this.prisma.storagePlace.findFirst({
          where: { id: dto.storagePlaceId, branchId: ctx.branchId, isActive: true },
          select: { id: true },
        })
      : await this.prisma.storagePlace.findFirst({
          where: { branchId: ctx.branchId, isActive: true },
          orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }],
          select: { id: true },
        });
    if (!place) {
      httpFail(400, 'This branch has no storage place to put it in');
    }

    const batches = dto.batches ?? 1;
    const outputQty = new Prisma.Decimal(dto.outputQty);
    if (outputQty.lte(0)) {
      // A batch that yielded nothing is a write-off of the ingredients, with
      // a reason — not a production of zero (card #114).
      httpFail(400, 'A batch has to yield something — write the ingredients off instead');
    }

    return this.prisma.$transaction((tx) =>
      this.ledger.produce(tx, {
        branchId: ctx.branchId,
        productId: product.id,
        storagePlaceId: place.id,
        batches,
        outputQty,
        createdBy: ctx.userId,
        note: dto.note ?? null,
      }),
    );
  }
}

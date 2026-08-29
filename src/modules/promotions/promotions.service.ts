import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service';
import { httpFail } from '../../common/utils/http-fail';
import { RequestContext } from '../../common/types/request-context';
import { CreatePromotionDto } from './dto/create-promotion.dto';
import { UpdatePromotionDto } from './dto/update-promotion.dto';
import { PromotionTargetDto } from './dto/promotion-target.dto';

const PROMOTION_INCLUDE = { targets: true } satisfies Prisma.PromotionInclude;

type TargetShape = PromotionTargetDto;
interface PromoShape {
  type: 'PERCENT_OFF' | 'FIXED_OFF' | 'FIXED_PRICE' | 'BUY_X_GET_Y';
  scope: 'ORDER' | 'ITEMS';
  percent?: number | null;
  amount?: number | null;
  timeFromMinutes?: number | null;
  timeToMinutes?: number | null;
  targets: TargetShape[];
}

@Injectable()
export class PromotionsService {
  constructor(private readonly prisma: PrismaService) {}

  list(ctx: RequestContext) {
    return this.prisma.promotion.findMany({
      where: { branchId: ctx.branchId },
      include: PROMOTION_INCLUDE,
      orderBy: [{ isActive: 'desc' }, { priority: 'desc' }, { nameEn: 'asc' }],
    });
  }

  async get(ctx: RequestContext, id: string) {
    const promotion = await this.prisma.promotion.findFirst({
      where: { id, branchId: ctx.branchId },
      include: PROMOTION_INCLUDE,
    });
    if (!promotion) throw new NotFoundException('Promotion not found');
    return promotion;
  }

  async create(ctx: RequestContext, dto: CreatePromotionDto) {
    const scope = dto.scope ?? 'ITEMS';
    const targets = dto.targets ?? [];
    this.validate({ ...dto, scope, targets });
    await this.assertTargetsBelongToBranch(ctx, targets);

    return this.prisma.promotion.create({
      data: {
        branchId: ctx.branchId,
        nameEn: dto.nameEn,
        nameRu: dto.nameRu,
        nameTm: dto.nameTm,
        type: dto.type,
        scope,
        percent: dto.percent ?? null,
        amount: dto.amount ?? null,
        maxDiscountAmount: dto.maxDiscountAmount ?? null,
        maxRewardSets: dto.maxRewardSets ?? null,
        startsAt: dto.startsAt ? new Date(dto.startsAt) : null,
        endsAt: dto.endsAt ? new Date(dto.endsAt) : null,
        daysOfWeek: dto.daysOfWeek ?? [],
        timeFromMinutes: dto.timeFromMinutes ?? null,
        timeToMinutes: dto.timeToMinutes ?? null,
        minOrderAmount: dto.minOrderAmount ?? null,
        maxUses: dto.maxUses ?? null,
        priority: dto.priority ?? 0,
        isExclusive: dto.isExclusive ?? false,
        isActive: dto.isActive ?? true,
        targets: { create: targets.map((t) => this.targetCreateData(t)) },
      },
      include: PROMOTION_INCLUDE,
    });
  }

  async update(ctx: RequestContext, id: string, dto: UpdatePromotionDto) {
    const existing = await this.get(ctx, id);

    // Validate the merged result so partial edits can't produce an invalid
    // promotion (e.g. switching type without clearing the old value field).
    const merged: PromoShape = {
      type: dto.type ?? existing.type,
      scope: dto.scope ?? existing.scope,
      percent: dto.percent !== undefined ? dto.percent : numberOrNull(existing.percent),
      amount: dto.amount !== undefined ? dto.amount : numberOrNull(existing.amount),
      timeFromMinutes:
        dto.timeFromMinutes !== undefined ? dto.timeFromMinutes : existing.timeFromMinutes,
      timeToMinutes:
        dto.timeToMinutes !== undefined ? dto.timeToMinutes : existing.timeToMinutes,
      targets: dto.targets ?? existing.targets.map(toTargetDto),
    };
    this.validate(merged);
    if (dto.targets) await this.assertTargetsBelongToBranch(ctx, dto.targets);

    return this.prisma.$transaction(async (tx) => {
      if (dto.targets) {
        await tx.promotionTarget.deleteMany({ where: { promotionId: id } });
      }
      return tx.promotion.update({
        where: { id },
        data: {
          nameEn: dto.nameEn,
          nameRu: dto.nameRu,
          nameTm: dto.nameTm,
          type: dto.type,
          scope: dto.scope,
          percent: dto.percent,
          amount: dto.amount,
          maxDiscountAmount: dto.maxDiscountAmount,
          maxRewardSets: dto.maxRewardSets,
          // `undefined` leaves the column alone, explicit `null` clears it —
          // without the distinction a campaign window could be set but never
          // removed. Every other nullable field below already passes `null`
          // straight through.
          startsAt:
            dto.startsAt !== undefined ? (dto.startsAt ? new Date(dto.startsAt) : null) : undefined,
          endsAt: dto.endsAt !== undefined ? (dto.endsAt ? new Date(dto.endsAt) : null) : undefined,
          daysOfWeek: dto.daysOfWeek,
          timeFromMinutes: dto.timeFromMinutes,
          timeToMinutes: dto.timeToMinutes,
          minOrderAmount: dto.minOrderAmount,
          maxUses: dto.maxUses,
          priority: dto.priority,
          isExclusive: dto.isExclusive,
          isActive: dto.isActive,
          ...(dto.targets
            ? { targets: { create: dto.targets.map((t) => this.targetCreateData(t)) } }
            : {}),
        },
        include: PROMOTION_INCLUDE,
      });
    });
  }

  async remove(ctx: RequestContext, id: string) {
    await this.get(ctx, id);
    await this.prisma.promotion.delete({ where: { id } });
    return { deleted: true, id };
  }

  // ---------------------------------------------------------------------
  // Validation
  // ---------------------------------------------------------------------

  private validate(p: PromoShape): void {
    const has = (v: number | null | undefined) => v !== null && v !== undefined;

    // One time bound without the other is meaningless.
    if (has(p.timeFromMinutes) !== has(p.timeToMinutes)) {
      httpFail(400, 'timeFromMinutes and timeToMinutes must both be set or both omitted');
    }

    // Every target references exactly one of dish/category/combo.
    for (const t of p.targets) {
      const set = [t.dishId, t.categoryId, t.comboId].filter(Boolean).length;
      if (set !== 1) {
        httpFail(400, 'Each target must reference exactly one of dishId, categoryId, or comboId');
      }
    }

    switch (p.type) {
      case 'PERCENT_OFF':
        if (!has(p.percent)) httpFail(400, 'PERCENT_OFF requires percent');
        if (has(p.amount)) httpFail(400, 'PERCENT_OFF must not set amount');
        this.validateItemsOrOrderTargets(p);
        break;
      case 'FIXED_OFF':
        if (!has(p.amount)) httpFail(400, 'FIXED_OFF requires amount');
        if (has(p.percent)) httpFail(400, 'FIXED_OFF must not set percent');
        this.validateItemsOrOrderTargets(p);
        break;
      case 'FIXED_PRICE':
        if (!has(p.amount)) httpFail(400, 'FIXED_PRICE requires amount (the new price)');
        if (has(p.percent)) httpFail(400, 'FIXED_PRICE must not set percent');
        if (p.scope !== 'ITEMS') httpFail(400, 'FIXED_PRICE must be scope ITEMS');
        this.requireAppliesTargets(p);
        break;
      case 'BUY_X_GET_Y':
        if (p.scope !== 'ITEMS') httpFail(400, 'BUY_X_GET_Y must be scope ITEMS');
        if (has(p.percent) || has(p.amount)) {
          httpFail(400, 'BUY_X_GET_Y carries its values on targets, not percent/amount');
        }
        this.validateBuyXGetYTargets(p);
        break;
    }
  }

  private validateItemsOrOrderTargets(p: PromoShape): void {
    if (p.scope === 'ORDER') {
      if (p.targets.length > 0) httpFail(400, 'ORDER-scope promotions take no targets');
    } else {
      this.requireAppliesTargets(p);
    }
  }

  private requireAppliesTargets(p: PromoShape): void {
    if (p.targets.length === 0) httpFail(400, 'ITEMS-scope promotions need at least one target');
    if (!p.targets.every((t) => t.role === 'APPLIES')) {
      httpFail(400, 'This promotion type only takes APPLIES targets');
    }
  }

  private validateBuyXGetYTargets(p: PromoShape): void {
    const buy = p.targets.filter((t) => t.role === 'BUY');
    const get = p.targets.filter((t) => t.role === 'GET');
    if (buy.length === 0) httpFail(400, 'BUY_X_GET_Y needs at least one BUY target');
    if (get.length === 0) httpFail(400, 'BUY_X_GET_Y needs at least one GET target');
    if (p.targets.some((t) => t.role === 'APPLIES')) {
      httpFail(400, 'BUY_X_GET_Y targets must be BUY or GET, not APPLIES');
    }
    for (const g of get) {
      if (g.discountPercent === null || g.discountPercent === undefined) {
        httpFail(400, 'Each GET target needs a discountPercent (100 = free)');
      }
    }
  }

  private async assertTargetsBelongToBranch(
    ctx: RequestContext,
    targets: PromotionTargetDto[],
  ): Promise<void> {
    const dishIds = [...new Set(targets.map((t) => t.dishId).filter((v): v is string => !!v))];
    const categoryIds = [
      ...new Set(targets.map((t) => t.categoryId).filter((v): v is string => !!v)),
    ];
    const comboIds = [...new Set(targets.map((t) => t.comboId).filter((v): v is string => !!v))];

    if (dishIds.length) {
      const n = await this.prisma.dish.count({
        where: { id: { in: dishIds }, branchId: ctx.branchId },
      });
      if (n !== dishIds.length) httpFail(400, 'One or more target dishes do not belong to this branch');
    }
    if (categoryIds.length) {
      const n = await this.prisma.category.count({
        where: { id: { in: categoryIds }, branchId: ctx.branchId },
      });
      if (n !== categoryIds.length) {
        httpFail(400, 'One or more target categories do not belong to this branch');
      }
    }
    if (comboIds.length) {
      const n = await this.prisma.combo.count({
        where: { id: { in: comboIds }, branchId: ctx.branchId },
      });
      if (n !== comboIds.length) {
        httpFail(400, 'One or more target combos do not belong to this branch');
      }
    }
  }

  private targetCreateData(t: PromotionTargetDto) {
    return {
      role: t.role,
      dishId: t.dishId ?? null,
      categoryId: t.categoryId ?? null,
      comboId: t.comboId ?? null,
      quantity: t.quantity ?? 1,
      discountPercent: t.discountPercent ?? null,
    };
  }
}

function numberOrNull(d: Prisma.Decimal | null): number | null {
  return d === null ? null : Number(d);
}

function toTargetDto(t: {
  role: string;
  dishId: string | null;
  categoryId: string | null;
  comboId: string | null;
  quantity: number;
  discountPercent: Prisma.Decimal | null;
}): PromotionTargetDto {
  return {
    role: t.role as PromotionTargetDto['role'],
    dishId: t.dishId ?? undefined,
    categoryId: t.categoryId ?? undefined,
    comboId: t.comboId ?? undefined,
    quantity: t.quantity,
    discountPercent: t.discountPercent === null ? undefined : Number(t.discountPercent),
  };
}

import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../common/prisma/prisma.service';
import { httpFail } from '../../common/utils/http-fail';
import { RequestContext } from '../../common/types/request-context';
import { CreateCategoryDto } from './dto/create-category.dto';
import { UpdateCategoryDto } from './dto/update-category.dto';
import { CreateDishDto } from './dto/create-dish.dto';
import { UpdateDishDto } from './dto/update-dish.dto';
import { CreateExtraDto } from './dto/create-extra.dto';
import { UpdateExtraDto } from './dto/update-extra.dto';
import { CreateComboDto } from './dto/create-combo.dto';
import { UpdateComboDto } from './dto/update-combo.dto';
import { UpsertComboSlotDto } from './dto/upsert-combo-slot.dto';

@Injectable()
export class MenuService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------------------------------------------------------------------
  // Categories
  // ---------------------------------------------------------------------

  listCategories(ctx: RequestContext) {
    return this.prisma.category.findMany({
      where: { branchId: ctx.branchId },
      orderBy: { sortOrder: 'asc' },
    });
  }

  async createCategory(ctx: RequestContext, dto: CreateCategoryDto) {
    if (dto.parentCategoryId) {
      await this.requireSameBranch('category', dto.parentCategoryId, ctx.branchId);
    }
    return this.prisma.category.create({
      data: { branchId: ctx.branchId, ...dto },
    });
  }

  async updateCategory(ctx: RequestContext, id: string, dto: UpdateCategoryDto) {
    await this.findOwned('category', id, ctx.branchId);
    if (dto.parentCategoryId) {
      await this.requireSameBranch('category', dto.parentCategoryId, ctx.branchId);
    }
    return this.prisma.category.update({ where: { id }, data: dto });
  }

  async deleteCategory(ctx: RequestContext, id: string) {
    await this.findOwned('category', id, ctx.branchId);
    return this.prisma.category.update({ where: { id }, data: { isActive: false } });
  }

  // ---------------------------------------------------------------------
  // Dishes
  // ---------------------------------------------------------------------

  async listDishes(ctx: RequestContext) {
    const dishes = await this.prisma.dish.findMany({
      where: { branchId: ctx.branchId, deletedAt: null },
      include: { dishesExtras: true },
    });
    return dishes.map((d) => this.toDishResponse(d));
  }

  async createDish(ctx: RequestContext, dto: CreateDishDto) {
    const { extraIds, ...fields } = dto;
    if (fields.categoryId) await this.requireSameBranch('category', fields.categoryId, ctx.branchId);
    if (fields.kitchenStationId) {
      await this.requireSameBranch('kitchenStation', fields.kitchenStationId, ctx.branchId);
    }
    if (extraIds?.length) await this.requireAllSameBranch('extra', extraIds, ctx.branchId);

    const dish = await this.prisma.dish.create({
      data: {
        branchId: ctx.branchId,
        ...fields,
        dishesExtras: extraIds?.length
          ? { create: extraIds.map((extraId) => ({ extraId })) }
          : undefined,
      },
      include: { dishesExtras: true },
    });
    return this.toDishResponse(dish);
  }

  async updateDish(ctx: RequestContext, id: string, dto: UpdateDishDto) {
    await this.findOwned('dish', id, ctx.branchId);
    const { extraIds, ...fields } = dto;
    if (fields.categoryId) await this.requireSameBranch('category', fields.categoryId, ctx.branchId);
    if (fields.kitchenStationId) {
      await this.requireSameBranch('kitchenStation', fields.kitchenStationId, ctx.branchId);
    }
    if (extraIds) await this.requireAllSameBranch('extra', extraIds, ctx.branchId);

    if (extraIds) {
      await this.prisma.dishExtra.deleteMany({ where: { dishId: id } });
    }
    const dish = await this.prisma.dish.update({
      where: { id },
      data: {
        ...fields,
        dishesExtras: extraIds ? { create: extraIds.map((extraId) => ({ extraId })) } : undefined,
      },
      include: { dishesExtras: true },
    });
    return this.toDishResponse(dish);
  }

  async deleteDish(ctx: RequestContext, id: string) {
    await this.findOwned('dish', id, ctx.branchId);
    return this.prisma.dish.update({ where: { id }, data: { deletedAt: new Date() } });
  }

  async addToStoplist(ctx: RequestContext, dishId: string) {
    await this.findOwned('dish', dishId, ctx.branchId);
    return this.prisma.dish.update({
      where: { id: dishId },
      data: { isStoplisted: true, stoplistedAt: new Date() },
    });
  }

  async removeFromStoplist(ctx: RequestContext, dishId: string) {
    await this.findOwned('dish', dishId, ctx.branchId);
    return this.prisma.dish.update({
      where: { id: dishId },
      data: { isStoplisted: false, stoplistedAt: null },
    });
  }

  // ---------------------------------------------------------------------
  // Extras
  // ---------------------------------------------------------------------

  listExtras(ctx: RequestContext) {
    return this.prisma.extra.findMany({ where: { branchId: ctx.branchId } });
  }

  createExtra(ctx: RequestContext, dto: CreateExtraDto) {
    return this.prisma.extra.create({ data: { branchId: ctx.branchId, ...dto } });
  }

  async updateExtra(ctx: RequestContext, id: string, dto: UpdateExtraDto) {
    await this.findOwned('extra', id, ctx.branchId);
    return this.prisma.extra.update({ where: { id }, data: dto });
  }

  async deleteExtra(ctx: RequestContext, id: string) {
    await this.findOwned('extra', id, ctx.branchId);
    return this.prisma.extra.update({ where: { id }, data: { isActive: false } });
  }

  // ---------------------------------------------------------------------
  // Combos
  // ---------------------------------------------------------------------

  listCombos(ctx: RequestContext) {
    return this.prisma.combo.findMany({
      where: { branchId: ctx.branchId, deletedAt: null },
      include: { slots: { include: { options: true }, orderBy: { sortOrder: 'asc' } } },
    });
  }

  async createCombo(ctx: RequestContext, dto: CreateComboDto) {
    const dishIds = dto.slots.flatMap((s) => s.options.map((o) => o.dishId));
    await this.requireAllSameBranch('dish', dishIds, ctx.branchId);

    return this.prisma.combo.create({
      data: {
        branchId: ctx.branchId,
        name: dto.name,
        basePrice: dto.basePrice,
        description: dto.description,
        imageId: dto.imageId,
        slots: {
          create: dto.slots.map((slot) => ({
            name: slot.name,
            quantity: slot.quantity,
            minSelection: slot.minSelection,
            maxSelection: slot.maxSelection,
            isRequired: slot.isRequired,
            sortOrder: slot.sortOrder,
            options: { create: slot.options },
          })),
        },
      },
      include: { slots: { include: { options: true } } },
    });
  }

  async updateCombo(ctx: RequestContext, id: string, dto: UpdateComboDto) {
    await this.findOwned('combo', id, ctx.branchId);
    return this.prisma.combo.update({ where: { id }, data: dto });
  }

  async deleteCombo(ctx: RequestContext, id: string) {
    await this.findOwned('combo', id, ctx.branchId);
    return this.prisma.combo.update({ where: { id }, data: { deletedAt: new Date() } });
  }

  async upsertComboSlot(
    ctx: RequestContext,
    comboId: string,
    dto: UpsertComboSlotDto & { id?: string },
  ) {
    await this.findOwned('combo', comboId, ctx.branchId);
    const dishIds = dto.options.map((o) => o.dishId);
    await this.requireAllSameBranch('dish', dishIds, ctx.branchId);

    return this.prisma.$transaction(async (tx) => {
      let slotId = dto.id;
      const slotFields = {
        name: dto.name,
        quantity: dto.quantity,
        minSelection: dto.minSelection,
        maxSelection: dto.maxSelection,
        isRequired: dto.isRequired,
        sortOrder: dto.sortOrder,
      };

      if (slotId) {
        const existing = await tx.comboSlot.findUnique({ where: { id: slotId } });
        if (!existing || existing.comboId !== comboId) {
          httpFail(400, 'Slot does not belong to this combo');
        }
        await tx.comboSlot.update({ where: { id: slotId }, data: slotFields });
      } else {
        const created = await tx.comboSlot.create({ data: { comboId, ...slotFields } });
        slotId = created.id;
      }

      // Replace options wholesale — not diffed/merged.
      await tx.comboSlotOption.deleteMany({ where: { comboSlotId: slotId } });
      await tx.comboSlotOption.createMany({
        data: dto.options.map((o) => ({ ...o, comboSlotId: slotId! })),
      });

      return tx.comboSlot.findUnique({
        where: { id: slotId },
        include: { options: true },
      });
    });
  }

  async deleteComboSlot(ctx: RequestContext, comboId: string, slotId: string) {
    await this.findOwned('combo', comboId, ctx.branchId);
    const slot = await this.prisma.comboSlot.findUnique({ where: { id: slotId } });
    if (!slot || slot.comboId !== comboId) {
      httpFail(400, 'Slot does not belong to this combo');
    }
    return this.prisma.comboSlot.delete({ where: { id: slotId } });
  }

  // ---------------------------------------------------------------------
  // Catalog
  // ---------------------------------------------------------------------

  /// Nested for the ordering UI: categories carry their own dishes, and
  /// each dish carries its extras as full objects (not just ids) — unlike
  /// the flat admin list endpoints above, which stay lightweight for a
  /// management table view.
  async getCatalog(ctx: RequestContext) {
    const [categories, dishes, combos] = await Promise.all([
      this.prisma.category.findMany({
        where: { branchId: ctx.branchId, isActive: true },
        orderBy: { sortOrder: 'asc' },
      }),
      this.prisma.dish.findMany({
        where: { branchId: ctx.branchId, isActive: true, isStoplisted: false, deletedAt: null },
        include: { dishesExtras: { include: { extra: true } } },
      }),
      this.prisma.combo.findMany({
        where: { branchId: ctx.branchId, isActive: true, deletedAt: null },
        include: { slots: { include: { options: true }, orderBy: { sortOrder: 'asc' } } },
      }),
    ]);

    const dishesWithExtras = dishes.map((dish) => {
      const { dishesExtras, categoryId, ...rest } = dish;
      return {
        ...rest,
        categoryId,
        extras: dishesExtras.filter((de) => de.extra.isActive).map((de) => de.extra),
      };
    });

    const dishesByCategory = new Map<string, typeof dishesWithExtras>();
    const uncategorized: typeof dishesWithExtras = [];
    for (const dish of dishesWithExtras) {
      if (!dish.categoryId) {
        uncategorized.push(dish);
        continue;
      }
      if (!dishesByCategory.has(dish.categoryId)) dishesByCategory.set(dish.categoryId, []);
      dishesByCategory.get(dish.categoryId)!.push(dish);
    }

    const categoriesWithDishes = categories.map((category) => ({
      ...category,
      dishes: dishesByCategory.get(category.id) ?? [],
    }));

    if (uncategorized.length > 0) {
      categoriesWithDishes.push({
        id: null,
        branchId: ctx.branchId,
        parentCategoryId: null,
        imageId: null,
        name: 'Uncategorized',
        sortOrder: Number.MAX_SAFE_INTEGER,
        isActive: true,
        dishes: uncategorized,
      } as unknown as (typeof categoriesWithDishes)[number]);
    }

    return { categories: categoriesWithDishes, combos };
  }

  // ---------------------------------------------------------------------
  // Shared helpers
  // ---------------------------------------------------------------------

  private toDishResponse(dish: { dishesExtras: { extraId: string }[] } & Record<string, unknown>) {
    const { dishesExtras, ...rest } = dish;
    return { ...rest, extraIds: dishesExtras.map((de) => de.extraId) };
  }

  private async findOwned(
    model: 'category' | 'dish' | 'extra' | 'combo',
    id: string,
    branchId: string,
  ) {
    const record = await (this.prisma[model] as any).findUnique({ where: { id } });
    if (!record || record.branchId !== branchId) {
      throw new NotFoundException(`${model} not found`);
    }
    return record;
  }

  private async requireSameBranch(
    model: 'category' | 'kitchenStation' | 'dish',
    id: string,
    branchId: string,
  ) {
    const record = await (this.prisma[model] as any).findUnique({ where: { id } });
    if (!record || record.branchId !== branchId) {
      httpFail(400, `${model} ${id} does not belong to this branch`);
    }
  }

  private async requireAllSameBranch(
    model: 'extra' | 'dish',
    ids: string[],
    branchId: string,
  ) {
    const uniqueIds = [...new Set(ids)];
    const count = await (this.prisma[model] as any).count({
      where: { id: { in: uniqueIds }, branchId },
    });
    if (count !== uniqueIds.length) {
      httpFail(400, `One or more ${model} ids do not belong to this branch`);
    }
  }
}

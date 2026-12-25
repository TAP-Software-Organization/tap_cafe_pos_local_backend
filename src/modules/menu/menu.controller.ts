import { isStaffClient, STAFF_CLIENT_HEADER } from '../public/guest-delay';
import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  Param,
  Patch,
  Post,
  Query,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiBody, ApiConsumes, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '../../common/guards/auth.guard';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { CurrentContext } from '../../common/decorators/current-context.decorator';
import type { RequestContext } from '../../common/types/request-context';
import { MenuService } from './menu.service';
import { withContentsFlag } from './category-delete';
import { CreateCategoryDto } from './dto/create-category.dto';
import { UpdateCategoryDto } from './dto/update-category.dto';
import { CreateDishDto } from './dto/create-dish.dto';
import { UpdateDishDto } from './dto/update-dish.dto';
import { AddDishCategoriesDto } from './dto/add-dish-categories.dto';
import { AddCategoryDishesDto } from './dto/add-category-dishes.dto';
import { SetActiveDto } from './dto/set-active.dto';
import { CreateExtraDto } from './dto/create-extra.dto';
import { UpdateExtraDto } from './dto/update-extra.dto';
import { CreateComboDto } from './dto/create-combo.dto';
import { UpdateComboDto } from './dto/update-combo.dto';
import { UpsertComboSlotDto } from './dto/upsert-combo-slot.dto';
import { UploadImageDto } from './dto/upload-image.dto';
import { IMAGE_FOLDERS } from './image-folder';
import { ImageUploadService } from './image-upload.service';

@ApiTags('menu')
@Controller('menu')
@UseGuards(AuthGuard, PermissionGuard)
@ApiBearerAuth()
export class MenuController {
  constructor(
    private readonly menuService: MenuService,
    private readonly imageUploadService: ImageUploadService,
  ) {}

  // Images

  @Post('images')
  @RequirePermission('menu.manage')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 5 * 1024 * 1024 } }))
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      required: ['file', 'folder'],
      properties: {
        file: { type: 'string', format: 'binary' },
        folder: { type: 'string', enum: [...IMAGE_FOLDERS] },
      },
    },
  })
  @ApiOperation({ summary: 'Upload an image for categories, dishes, combos, or extras' })
  uploadImage(@UploadedFile() file: Express.Multer.File, @Body() dto: UploadImageDto) {
    return this.imageUploadService.upload(dto.folder, file);
  }

  @Delete('images/:id')
  @RequirePermission('menu.manage')
  @ApiOperation({
    summary: 'Delete an unused image (file + DB row). Fails if still attached to a menu item.',
  })
  deleteImage(@Param('id') id: string) {
    return this.imageUploadService.delete(id);
  }

  // Categories

  @Get('categories')
  @RequirePermission('menu.view')
  @ApiOperation({ summary: 'List categories' })
  listCategories(@CurrentContext() ctx: RequestContext) {
    return this.menuService.listCategories(ctx);
  }

  @Post('categories')
  @RequirePermission('menu.manage')
  @ApiOperation({ summary: 'Create a category' })
  createCategory(@CurrentContext() ctx: RequestContext, @Body() dto: CreateCategoryDto) {
    return this.menuService.createCategory(ctx, dto);
  }

  @Patch('categories/:id')
  @RequirePermission('menu.manage')
  @ApiOperation({ summary: 'Update a category' })
  updateCategory(
    @CurrentContext() ctx: RequestContext,
    @Param('id') id: string,
    @Body() dto: UpdateCategoryDto,
  ) {
    return this.menuService.updateCategory(ctx, id, dto);
  }

  @Delete('categories/:id')
  @RequirePermission('menu.manage')
  @ApiOperation({ summary: 'Delete a category or a folder (deletedAt set), optionally with its contents' })
  deleteCategory(
    @CurrentContext() ctx: RequestContext,
    @Param('id') id: string,
    @Query('withContents') withContents?: string,
  ) {
    return this.menuService.deleteCategory(ctx, id, withContentsFlag(withContents));
  }

  @Patch('categories/:id/active')
  @RequirePermission('menu.set_active')
  @ApiOperation({ summary: 'Activate or deactivate a category in the ordering catalog' })
  setCategoryActive(
    @CurrentContext() ctx: RequestContext,
    @Param('id') id: string,
    @Body() dto: SetActiveDto,
  ) {
    return this.menuService.setCategoryActive(ctx, id, dto.isActive);
  }

  @Post('categories/:id/dishes')
  @RequirePermission('menu.manage')
  @ApiOperation({
    summary: 'Add multiple dishes to a category without replacing existing links',
  })
  addCategoryDishes(
    @CurrentContext() ctx: RequestContext,
    @Param('id') id: string,
    @Body() dto: AddCategoryDishesDto,
  ) {
    return this.menuService.addCategoryDishes(ctx, id, dto.dishIds);
  }

  // Dishes

  @Get('dishes')
  @RequirePermission('menu.view')
  @ApiOperation({ summary: 'List dishes' })
  listDishes(@CurrentContext() ctx: RequestContext) {
    return this.menuService.listDishes(ctx);
  }

  /// Из чего блюдо — для кассира, отвечающего гостю «а что в нём?».
  ///
  /// Только названия продуктов, без граммов и без денег: техкарта целиком —
  /// дело склада, а кассиру нужно сказать «курица, рис, морковь, лук».
  /// Порция со своей картой отдаёт свою (variantId), иначе — карта блюда.
  @Get('dishes/:id/composition')
  @RequirePermission('menu.view')
  @ApiOperation({ summary: 'Ingredient names of a dish — no quantities, no costs' })
  composition(
    @CurrentContext() ctx: RequestContext,
    @Param('id') id: string,
    @Query('variantId') variantId?: string,
  ) {
    return this.menuService.composition(ctx, id, variantId);
  }

  @Post('dishes')
  @RequirePermission('menu.manage')
  @ApiOperation({ summary: 'Create a dish' })
  createDish(@CurrentContext() ctx: RequestContext, @Body() dto: CreateDishDto) {
    return this.menuService.createDish(ctx, dto);
  }

  @Patch('dishes/:id')
  @RequirePermission('menu.manage')
  @ApiOperation({ summary: 'Update a dish' })
  updateDish(
    @CurrentContext() ctx: RequestContext,
    @Param('id') id: string,
    @Body() dto: UpdateDishDto,
    @Headers(STAFF_CLIENT_HEADER) client?: string,
  ) {
    // #170: касса с заголовком видит время без запаса — её число верное.
    return this.menuService.updateDish(ctx, id, dto, { staffClient: isStaffClient(client) });
  }

  @Post('dishes/:id/categories')
  @RequirePermission('menu.manage')
  @ApiOperation({ summary: 'Add a dish to more categories without replacing existing links' })
  addDishCategories(
    @CurrentContext() ctx: RequestContext,
    @Param('id') id: string,
    @Body() dto: AddDishCategoriesDto,
  ) {
    return this.menuService.addDishCategories(ctx, id, dto.categoryIds);
  }

  @Patch('dishes/:id/active')
  @RequirePermission('menu.set_active')
  @ApiOperation({ summary: 'Activate or deactivate a dish in the ordering catalog' })
  setDishActive(
    @CurrentContext() ctx: RequestContext,
    @Param('id') id: string,
    @Body() dto: SetActiveDto,
  ) {
    return this.menuService.setDishActive(ctx, id, dto.isActive);
  }

  @Delete('dishes/:id')
  @RequirePermission('menu.manage')
  @ApiOperation({ summary: 'Soft-delete a dish (deletedAt set)' })
  deleteDish(@CurrentContext() ctx: RequestContext, @Param('id') id: string) {
    return this.menuService.deleteDish(ctx, id);
  }

  // Extras

  @Get('extras')
  @RequirePermission('menu.view')
  @ApiOperation({ summary: 'List extras' })
  listExtras(@CurrentContext() ctx: RequestContext) {
    return this.menuService.listExtras(ctx);
  }

  @Post('extras')
  @RequirePermission('menu.manage')
  @ApiOperation({ summary: 'Create an extra' })
  createExtra(@CurrentContext() ctx: RequestContext, @Body() dto: CreateExtraDto) {
    return this.menuService.createExtra(ctx, dto);
  }

  @Patch('extras/:id')
  @RequirePermission('menu.manage')
  @ApiOperation({ summary: 'Update an extra' })
  updateExtra(
    @CurrentContext() ctx: RequestContext,
    @Param('id') id: string,
    @Body() dto: UpdateExtraDto,
  ) {
    return this.menuService.updateExtra(ctx, id, dto);
  }

  @Delete('extras/:id')
  @RequirePermission('menu.manage')
  @ApiOperation({ summary: 'Soft-delete an extra (isActive=false)' })
  deleteExtra(@CurrentContext() ctx: RequestContext, @Param('id') id: string) {
    return this.menuService.deleteExtra(ctx, id);
  }

  // Combos

  @Get('combos')
  @RequirePermission('menu.view')
  @ApiOperation({ summary: 'List combos, with their slot/option tree' })
  listCombos(@CurrentContext() ctx: RequestContext) {
    return this.menuService.listCombos(ctx);
  }

  @Post('combos')
  @RequirePermission('menu.manage')
  @ApiOperation({ summary: 'Create a combo with its full slot/option tree in one call' })
  createCombo(@CurrentContext() ctx: RequestContext, @Body() dto: CreateComboDto) {
    return this.menuService.createCombo(ctx, dto);
  }

  @Patch('combos/:id')
  @RequirePermission('menu.manage')
  @ApiOperation({ summary: 'Update a combo\'s top-level fields (slots managed via /combos/{id}/slots)' })
  updateCombo(
    @CurrentContext() ctx: RequestContext,
    @Param('id') id: string,
    @Body() dto: UpdateComboDto,
  ) {
    return this.menuService.updateCombo(ctx, id, dto);
  }

  @Patch('combos/:id/active')
  @RequirePermission('menu.set_active')
  @ApiOperation({ summary: 'Activate or deactivate a combo in the ordering catalog' })
  setComboActive(
    @CurrentContext() ctx: RequestContext,
    @Param('id') id: string,
    @Body() dto: SetActiveDto,
  ) {
    return this.menuService.setComboActive(ctx, id, dto.isActive);
  }

  @Delete('combos/:id')
  @RequirePermission('menu.manage')
  @ApiOperation({ summary: 'Soft-delete a combo (deletedAt set)' })
  deleteCombo(@CurrentContext() ctx: RequestContext, @Param('id') id: string) {
    return this.menuService.deleteCombo(ctx, id);
  }

  @Post('combos/:id/slots')
  @RequirePermission('menu.manage')
  @ApiOperation({ summary: 'Add a new slot to a combo' })
  createComboSlot(
    @CurrentContext() ctx: RequestContext,
    @Param('id') comboId: string,
    @Body() dto: UpsertComboSlotDto,
  ) {
    return this.menuService.upsertComboSlot(ctx, comboId, dto);
  }

  @Patch('combos/:id/slots/:slotId')
  @RequirePermission('menu.manage')
  @ApiOperation({ summary: 'Edit a slot — replaces its options wholesale with the submitted array' })
  updateComboSlot(
    @CurrentContext() ctx: RequestContext,
    @Param('id') comboId: string,
    @Param('slotId') slotId: string,
    @Body() dto: UpsertComboSlotDto,
  ) {
    return this.menuService.upsertComboSlot(ctx, comboId, { ...dto, id: slotId });
  }

  @Delete('combos/:id/slots/:slotId')
  @RequirePermission('menu.manage')
  @ApiOperation({ summary: 'Remove a slot from a combo' })
  deleteComboSlot(
    @CurrentContext() ctx: RequestContext,
    @Param('id') comboId: string,
    @Param('slotId') slotId: string,
  ) {
    return this.menuService.deleteComboSlot(ctx, comboId, slotId);
  }

  // Catalog

  @Get('catalog')
  @RequirePermission('menu.view')
  @ApiOperation({ summary: 'Active catalog for the ordering UI' })
  getCatalog(@CurrentContext() ctx: RequestContext) {
    return this.menuService.getCatalog(ctx);
  }
}

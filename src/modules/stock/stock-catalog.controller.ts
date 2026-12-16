import { Body, Controller, Delete, Get, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';

import { CurrentContext } from '../../common/decorators/current-context.decorator';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { AuthGuard } from '../../common/guards/auth.guard';
import { PermissionGuard } from '../../common/guards/permission.guard';
import type { RequestContext } from '../../common/types/request-context';
import {
  CreateProductDto,
  CreateStockCategoryDto,
  CreateProductUnitDto,
  CreateStoragePlaceDto,
  CreateSupplierDto,
  SetRecipeDto,
  UpdateProductDto,
} from './dto/stock-catalog.dto';
import { StockCatalogService } from './stock-catalog.service';

/**
 * Naming what the cafe holds, from the till (card #134).
 *
 * Reading the catalogue is `stock.view` — the receiving and write-off screens
 * need the names, and whoever may see the shelf may read what is on it.
 * Changing it is `stock.manage`: a new ingredient, a tech card, a supplier
 * and a storage place are decisions about how the branch works, not about
 * today's delivery.
 */
@ApiTags('stock')
@Controller('stock')
@UseGuards(AuthGuard, PermissionGuard)
@ApiBearerAuth()
export class StockCatalogController {
  constructor(private readonly catalog: StockCatalogService) {}

  // ----- categories -----

  @Get('categories')
  @RequirePermission('stock.view', 'stock.manage')
  @ApiOperation({ summary: 'The groups the catalogue is sorted into' })
  categories(@CurrentContext() ctx: RequestContext, @Query('includeInactive') includeInactive?: string) {
    return this.catalog.listCategories(ctx.branchId, includeInactive === 'true');
  }

  @Post('categories')
  @RequirePermission('stock.manage')
  @ApiOperation({ summary: 'Name a new group' })
  createCategory(@CurrentContext() ctx: RequestContext, @Body() dto: CreateStockCategoryDto) {
    return this.catalog.createCategory(ctx.branchId, ctx.tenantId, dto);
  }

  @Patch('categories/:id')
  @RequirePermission('stock.manage')
  @ApiOperation({ summary: 'Rename a group or move it in the list' })
  updateCategory(
    @CurrentContext() ctx: RequestContext,
    @Param('id') id: string,
    @Body() dto: CreateStockCategoryDto,
  ) {
    return this.catalog.updateCategory(ctx.branchId, id, dto);
  }

  @Delete('categories/:id')
  @RequirePermission('stock.manage')
  @ApiOperation({ summary: 'Retire a group — its products move to «Остальные» and keep their place in it' })
  retireCategory(@CurrentContext() ctx: RequestContext, @Param('id') id: string) {
    return this.catalog.retireCategory(ctx.branchId, id);
  }

  // ----- products -----

  @Get('products')
  @RequirePermission('stock.view', 'stock.manage')
  @ApiOperation({ summary: 'Ingredients and semi-finished goods, with cost and what is on hand' })
  products(@CurrentContext() ctx: RequestContext, @Query('includeInactive') includeInactive?: string) {
    return this.catalog.listProducts(ctx.branchId, includeInactive === 'true');
  }

  @Get('products/:id/usage')
  @RequirePermission('stock.view', 'stock.manage')
  @ApiOperation({ summary: 'Where this product stands: the dishes, extras, combos and batches that take it' })
  productUsage(@CurrentContext() ctx: RequestContext, @Param('id') id: string) {
    return this.catalog.productUsage(ctx.branchId, id);
  }

  @Post('products')
  @RequirePermission('stock.manage')
  @ApiOperation({ summary: 'Name a new ingredient or semi-finished good' })
  createProduct(@CurrentContext() ctx: RequestContext, @Body() dto: CreateProductDto) {
    return this.catalog.createProduct(ctx.branchId, ctx.tenantId, dto);
  }

  @Patch('products/:id')
  @RequirePermission('stock.manage')
  @ApiOperation({ summary: 'Rename it, change what it is counted in, or set its low-stock warning' })
  updateProduct(
    @CurrentContext() ctx: RequestContext,
    @Param('id') id: string,
    @Body() dto: UpdateProductDto,
  ) {
    return this.catalog.updateProduct(ctx.branchId, id, dto);
  }

  @Delete('products/:id')
  @RequirePermission('stock.manage')
  @ApiOperation({ summary: 'Retire it — the ledger keeps every movement that names it' })
  retireProduct(@CurrentContext() ctx: RequestContext, @Param('id') id: string) {
    return this.catalog.retireProduct(ctx.branchId, id);
  }

  /// Убрать позицию совсем — когда она нигде не числится (Расул, 17 дек 2026).
  @Delete('products/:id/forever')
  @RequirePermission('stock.manage')
  @ApiOperation({
    summary: 'Delete it for good — only while nothing anywhere names it',
    description:
      'Retiring keeps the row because the ledger, the recipes and the invoices point at it. An ' +
      'item typed in by mistake and never touched has none of that, and would otherwise sit in ' +
      'the list for ever. Refuses with 409 and says where it still stands.',
  })
  deleteProduct(@CurrentContext() ctx: RequestContext, @Param('id') id: string) {
    return this.catalog.deleteProduct(ctx.branchId, id);
  }

  @Post('products/:id/units')
  @RequirePermission('stock.manage')
  @ApiOperation({ summary: 'How it is bought: a case, a sack, and what that is in base units' })
  addUnit(
    @CurrentContext() ctx: RequestContext,
    @Param('id') id: string,
    @Body() dto: CreateProductUnitDto,
  ) {
    return this.catalog.addUnit(ctx.branchId, id, dto);
  }

  @Delete('units/:id')
  @RequirePermission('stock.manage')
  @ApiOperation({ summary: 'Stop offering that purchase unit' })
  removeUnit(@CurrentContext() ctx: RequestContext, @Param('id') id: string) {
    return this.catalog.removeUnit(ctx.branchId, id);
  }

  // ----- suppliers and places -----

  @Get('suppliers')
  @RequirePermission('stock.view', 'stock.manage')
  @ApiOperation({ summary: 'Whose name goes on a delivery note' })
  suppliers(@CurrentContext() ctx: RequestContext) {
    return this.catalog.listSuppliers(ctx.branchId);
  }

  @Post('suppliers')
  @RequirePermission('stock.manage')
  createSupplier(@CurrentContext() ctx: RequestContext, @Body() dto: CreateSupplierDto) {
    return this.catalog.createSupplier(ctx.branchId, dto);
  }

  @Patch('suppliers/:id')
  @RequirePermission('stock.manage')
  updateSupplier(
    @CurrentContext() ctx: RequestContext,
    @Param('id') id: string,
    @Body() dto: CreateSupplierDto,
  ) {
    return this.catalog.updateSupplier(ctx.branchId, id, dto);
  }

  @Get('places')
  @RequirePermission('stock.view', 'stock.manage')
  @ApiOperation({ summary: 'The store room, the kitchen, the bar' })
  places(@CurrentContext() ctx: RequestContext) {
    return this.catalog.listPlaces(ctx.branchId);
  }

  @Post('places')
  @RequirePermission('stock.manage')
  createPlace(@CurrentContext() ctx: RequestContext, @Body() dto: CreateStoragePlaceDto) {
    return this.catalog.createPlace(ctx.branchId, dto);
  }

  @Patch('places/:id')
  @RequirePermission('stock.manage')
  updatePlace(
    @CurrentContext() ctx: RequestContext,
    @Param('id') id: string,
    @Body() dto: CreateStoragePlaceDto,
  ) {
    return this.catalog.updatePlace(ctx.branchId, id, dto);
  }

  /// Фудкост каждого блюда — для списка блюд на кассе (Расул, 17 дек 2026).
  ///
  /// Право то же, что у остального склада: себестоимость — складская цифра, и
  /// администратору меню её не показывают (11 дек 2026).
  @Get('dish-costs')
  @RequirePermission('stock.view', 'stock.manage')
  dishCosts(@CurrentContext() ctx: RequestContext) {
    return this.catalog.dishCosts(ctx.branchId);
  }

  // ----- recipes -----

  @Get('recipes/:ownerKind/:ownerId')
  @RequirePermission('stock.view', 'stock.manage')
  @ApiOperation({ summary: 'What one of them takes out of the store room' })
  recipe(
    @CurrentContext() ctx: RequestContext,
    @Param('ownerKind') ownerKind: string,
    @Param('ownerId') ownerId: string,
  ) {
    return this.catalog.getRecipe(ctx.branchId, ownerKind, ownerId);
  }

  @Post('recipes')
  @RequirePermission('stock.manage')
  @ApiOperation({ summary: 'Replace a tech card — the whole card, never half of one' })
  setRecipe(@CurrentContext() ctx: RequestContext, @Body() dto: SetRecipeDto) {
    return this.catalog.setRecipe(ctx.branchId, dto);
  }
}

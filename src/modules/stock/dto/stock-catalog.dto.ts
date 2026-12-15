import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayNotEmpty,
  IsArray,
  IsBoolean,
  IsEnum,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { RECIPE_ORDER_TYPES, type RecipeOrderType } from '../recipe-order-types';

/// The catalogue as the till writes it. Field for field the same shape the
/// cafe admin sends to the cloud (`stock-admin.dto.ts` there): the two write
/// the same rows into the same synced tables, so a product typed on the
/// tablet and one typed in the browser have to come out identical.

/** What a product is held and counted in. Mirrors the StockUnit enum. */
export enum StockUnitDto {
  G = 'G',
  ML = 'ML',
  PCS = 'PCS',
}

/** What a recipe hangs off. Mirrors StockRecipeOwner. */
export enum RecipeOwnerDto {
  DISH = 'DISH',
  DISH_SIZE = 'DISH_SIZE',
  EXTRA = 'EXTRA',
  COMBO_OPTION = 'COMBO_OPTION',
  PRODUCT = 'PRODUCT',
}

export class CreateProductDto {
  @ApiProperty() @IsString() @MaxLength(120) nameEn!: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(120) nameRu?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(120) nameTm?: string;

  @ApiProperty({ enum: StockUnitDto })
  @IsEnum(StockUnitDto)
  baseUnit!: StockUnitDto;

  @ApiPropertyOptional({
    description:
      'Группа справочника. Null — позиция в «Остальных». Не передана — остаётся та, что была: ' +
      'старый экран кассы шлёт карточку целиком и про категории ещё не знает.',
    nullable: true,
  })
  @IsOptional()
  @IsUUID()
  categoryId?: string | null;

  @ApiPropertyOptional({
    description:
      'Место хранения, где позиция живёт. Null — кафе его не назвало. Не передано — остаётся ' +
      'то, что было: старый экран кассы шлёт карточку целиком и про дома ещё не знает. ' +
      'Остаток по-прежнему считается по движениям во всех местах, а не по этому полю.',
    nullable: true,
  })
  @IsOptional()
  @IsUUID()
  storagePlaceId?: string | null;

  @ApiPropertyOptional({ description: 'Warn below this. Null: no warning.' })
  @IsOptional()
  @IsNumber()
  @Min(0)
  minQty?: number;

  @ApiPropertyOptional({
    description:
      'What one run of this product’s recipe is expected to yield. Only for a semi-finished good.',
  })
  @IsOptional()
  @IsNumber()
  @Min(0)
  plannedYield?: number;

  @ApiPropertyOptional({
    description:
      'Typical waste in percent (peel, bones, frying). Fills the net of a new tech card line. Null: none. Left out: unchanged.',
  })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(99.99)
  wastePercent?: number | null;
}

export class UpdateProductDto extends CreateProductDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

/**
 * Группа справочника: «Виски», «Молочные изделия», «Приправы».
 *
 * Поле в поле то же, что кафе-админ шлёт в облако (`stock-admin.dto.ts` там):
 * обе стороны пишут одни и те же синхронизируемые строки, так что группа,
 * заведённая на кассе, и группа, заведённая в браузере, обязаны получиться
 * одинаковыми.
 *
 * «Остальные» сюда не попадают: это не строка таблицы, а то, как списки
 * читают пустой `categoryId` у позиции.
 */
export class CreateStockCategoryDto {
  @ApiProperty() @IsString() @MaxLength(120) nameEn!: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(120) nameRu?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(120) nameTm?: string;

  @ApiPropertyOptional({ description: 'Порядок в списке. Одинаковый — по имени.' })
  @IsOptional()
  @IsInt()
  @Min(0)
  sortOrder?: number;

  @ApiPropertyOptional() @IsOptional() @IsBoolean() isActive?: boolean;
}

export class CreateProductUnitDto {
  @ApiProperty({ description: 'What the cafe calls it: a case, a sack' })
  @IsString()
  @MaxLength(40)
  code!: string;

  @ApiProperty({
    description: 'What one of them is worth in the base unit: a 12.5 kg case is 12500 g',
  })
  @IsNumber()
  @Min(0.000001)
  factorToBase!: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  isPurchaseDefault?: boolean;
}

export class CreateSupplierDto {
  @ApiProperty() @IsString() @MaxLength(160) name!: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(40) phone?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(400) note?: string;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() isActive?: boolean;
}

export class CreateStoragePlaceDto {
  @ApiProperty() @IsString() @MaxLength(80) nameEn!: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(80) nameRu?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(80) nameTm?: string;

  @ApiPropertyOptional({ description: 'Who signs its stocktakes' })
  @IsOptional()
  @IsUUID()
  responsibleUserId?: string;

  @ApiPropertyOptional() @IsOptional() @IsBoolean() isActive?: boolean;
}

export class RecipeLineDto {
  @ApiProperty() @IsUUID() productId!: string;

  @ApiProperty({ description: 'What goes on the board, in the product’s base unit' })
  @IsNumber()
  @Min(0)
  grossQty!: number;

  @ApiPropertyOptional({
    description:
      'What is left after trimming and cooking — the yield. Not more than gross. Null: none. Left out: kept from the old line while the gross is the same, else the product’s typical waste.',
  })
  @IsOptional()
  @IsNumber()
  @Min(0)
  netQty?: number | null;

  @ApiPropertyOptional({
    description:
      'Which orders take this line off the shelf: a pizza box only for TAKEAWAY and DELIVERY. ' +
      'Null: every type. Left out: the line keeps what it had. Ignored for a semi-finished good.',
    enum: RECIPE_ORDER_TYPES,
    isArray: true,
    nullable: true,
  })
  @IsOptional()
  @IsArray()
  @ArrayNotEmpty()
  @IsIn(RECIPE_ORDER_TYPES, { each: true })
  orderTypes?: RecipeOrderType[] | null;
}

/** A whole recipe, replacing whatever the owner had. */
export class SetRecipeDto {
  @ApiProperty({ enum: RecipeOwnerDto })
  @IsEnum(RecipeOwnerDto)
  ownerKind!: RecipeOwnerDto;

  @ApiProperty() @IsUUID() ownerId!: string;

  @ApiProperty({ type: [RecipeLineDto] })
  @IsArray()
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => RecipeLineDto)
  lines!: RecipeLineDto[];
}

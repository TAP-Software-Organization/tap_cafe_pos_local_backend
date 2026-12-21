import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
  ArrayMaxSize,
} from 'class-validator';
import { DishVariantDto } from './dish-variant.dto';

export class UpdateDishDto {
  @ApiPropertyOptional({ maxLength: 250 })
  @IsOptional()
  @IsString()
  @MaxLength(250)
  nameEn?: string;

  @ApiPropertyOptional({ maxLength: 250 })
  @IsOptional()
  @IsString()
  @MaxLength(250)
  nameRu?: string;

  @ApiPropertyOptional({ maxLength: 250 })
  @IsOptional()
  @IsString()
  @MaxLength(250)
  nameTm?: string;

  /// Турецкий: колонка была, поля в карточке не было (Расул, 21 дек 2026).
  @ApiPropertyOptional({ maxLength: 250 })
  @IsOptional()
  @IsString()
  @MaxLength(250)
  nameTr?: string;

  @ApiPropertyOptional({ minimum: 0 })
  @IsOptional()
  @IsNumber()
  @Min(0)
  price?: number;

  @ApiPropertyOptional({ maxLength: 250 })
  @IsOptional()
  @IsString()
  @MaxLength(250)
  descriptionEn?: string;

  @ApiPropertyOptional({ maxLength: 250 })
  @IsOptional()
  @IsString()
  @MaxLength(250)
  descriptionRu?: string;

  @ApiPropertyOptional({ maxLength: 250 })
  @IsOptional()
  @IsString()
  @MaxLength(250)
  descriptionTm?: string;

  @ApiPropertyOptional({
    maxLength: 500,
    description: 'Free text — what is in the dish. Shown to guests and waiters.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  ingredientsEn?: string;

  @ApiPropertyOptional({ maxLength: 500 })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  ingredientsRu?: string;

  @ApiPropertyOptional({ maxLength: 500 })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  ingredientsTm?: string;

  @ApiPropertyOptional({ type: [String], description: 'Replace-all — categories this dish appears under (min 1)' })
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayUnique()
  @IsUUID('all', { each: true })
  categoryIds?: string[];

  /// Optional to send, but not nullable: a dish can be moved between stations
  /// and never taken off one. `@IsOptional` would wave an explicit null
  /// through to the database, where it fails as a 500 instead of a 400.
  @ApiPropertyOptional()
  @ValidateIf((o: UpdateDishDto) => o.kitchenStationId !== undefined)
  @IsUUID()
  kitchenStationId?: string;

  /// Stations that get this dish on paper too, besides its main one (card
  /// #176) — the grill and the cold kitchen off one burger. The main station
  /// in this list is ignored.
  @ApiPropertyOptional({ type: [String], description: 'More stations the whole line prints at' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @ArrayUnique()
  @IsUUID('all', { each: true })
  extraStationIds?: string[];

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  imageId?: string;

  /// Второй кадр — широкий, для планшета. Гостевой сайт рисует блюдо в
  /// квадрате, планшет — в той форме, какой кафе сняло меню. Пусто —
  /// планшету достаётся квадратный.
  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  imageWideId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  isNew?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  isComboOnly?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @ApiPropertyOptional({ type: [String], description: 'Replace-all — every extra this dish offers' })
  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @IsUUID('all', { each: true })
  extraIds?: string[];

  @ApiPropertyOptional({
    minimum: 1,
    maximum: 240,
    description:
      'How long the kitchen needs, in whole minutes. Omit it for a dish nobody has timed — ' +
      'that is not the same as zero, and every screen tells the two apart.',
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(240)
  prepMinutes?: number;

  @ApiPropertyOptional({
    type: [DishVariantDto],
    description:
      'Replace-all — the portions this dish is sold in (Small/Medium/Large). ' +
      'A dish with portions cannot be ordered without choosing one.',
  })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => DishVariantDto)
  variants?: DishVariantDto[];

  @ApiPropertyOptional({
    minimum: 0,
    description:
      'Where this dish sits in its category, as the cafe arranged it. Every ' +
      'screen reads the menu in this order, so the till and the guest tablet ' +
      'show the same shelf.',
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  sortOrder?: number;
}

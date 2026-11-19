import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { ComboSlotDto } from './combo-slot.dto';

export class CreateComboDto {
  @ApiProperty({ maxLength: 50, description: 'Required base translation' })
  @IsString()
  @MaxLength(50)
  nameEn!: string;

  @ApiPropertyOptional({ maxLength: 50 })
  @IsOptional()
  @IsString()
  @MaxLength(50)
  nameRu?: string;

  @ApiPropertyOptional({ maxLength: 50 })
  @IsOptional()
  @IsString()
  @MaxLength(50)
  nameTm?: string;

  @ApiProperty({ minimum: 0 })
  @IsNumber()
  @Min(0)
  basePrice!: number;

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

  @ApiPropertyOptional({ type: [String], description: 'Categories this combo appears under — a combo can belong to several' })
  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @IsUUID('all', { each: true })
  categoryIds?: string[];

  @ApiProperty({ type: [ComboSlotDto], description: 'Full slot/option tree, created in one call' })
  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => ComboSlotDto)
  slots!: ComboSlotDto[];
}

import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayUnique,
  IsArray,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { ComboSlotSelectionDto } from './combo-slot-selection.dto';
import { MAX_ITEM_QUANTITY, MAX_NOTE_LENGTH } from './add-item.dto';

export class UpdateItemDto {
  @ApiPropertyOptional({ maximum: MAX_ITEM_QUANTITY })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(MAX_ITEM_QUANTITY)
  quantity?: number;

  @ApiPropertyOptional({ maxLength: MAX_NOTE_LENGTH })
  @IsOptional()
  @IsString()
  @MaxLength(MAX_NOTE_LENGTH)
  note?: string;

  /// Какую порцию блюда теперь заказывают.
  ///
  /// DISH only. Гость, передумавший про размер, до сих пор означал удалить
  /// строку и добавить заново — с новым номером круга и новым тикетом на
  /// кухню, хотя блюдо то же самое.
  @ApiPropertyOptional({
    format: 'uuid',
    description: 'DISH only — switch the line to another portion of the same dish',
  })
  @IsOptional()
  @IsUUID()
  variantId?: string;

  @ApiPropertyOptional({
    type: [String],
    description: 'DISH only — replace extras wholesale when provided (empty array clears them)',
  })
  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @IsUUID('all', { each: true })
  extraIds?: string[];

  @ApiPropertyOptional({
    type: [ComboSlotSelectionDto],
    description: 'COMBO only — replace slot picks/extras wholesale when provided',
  })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ComboSlotSelectionDto)
  comboSlotSelections?: ComboSlotSelectionDto[];
}

import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayUnique,
  IsArray,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { ComboSlotSelectionDto } from './combo-slot-selection.dto';

/// A single line's quantity ceiling. Well above any real order, but low
/// enough that unitPrice * quantity can never overflow the Decimal(10,2)
/// money columns (max 99,999,999.99) and can't be used to spam huge rows.
export const MAX_ITEM_QUANTITY = 999;
/// Free-text note ceiling — bounds what ends up printed on a kitchen ticket
/// (see escpos-printer.ts) and stored, including from the unauthenticated
/// table tablet.
export const MAX_NOTE_LENGTH = 500;

export class AddItemDto {
  @ApiProperty({ enum: ['DISH', 'COMBO'] })
  @IsIn(['DISH', 'COMBO'])
  itemType!: 'DISH' | 'COMBO';

  @ApiPropertyOptional({ description: 'Required when itemType=DISH' })
  @ValidateIf((o) => o.itemType === 'DISH')
  @IsUUID()
  dishId?: string;

  @ApiPropertyOptional({ description: 'Required when itemType=COMBO' })
  @ValidateIf((o) => o.itemType === 'COMBO')
  @IsUUID()
  comboId?: string;

  @ApiPropertyOptional({ default: 1, maximum: MAX_ITEM_QUANTITY })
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

  @ApiPropertyOptional({
    description:
      'DISH only — which portion. Required when the dish is sold in portions ' +
      '(Small/Medium/Large); the line is refused without one.',
  })
  @IsOptional()
  @IsUUID()
  variantId?: string;

  @ApiPropertyOptional({ type: [String], description: 'DISH only — selected extras' })
  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @IsUUID('all', { each: true })
  extraIds?: string[];

  @ApiPropertyOptional({ type: [ComboSlotSelectionDto], description: 'COMBO only' })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ComboSlotSelectionDto)
  comboSlotSelections?: ComboSlotSelectionDto[];
}

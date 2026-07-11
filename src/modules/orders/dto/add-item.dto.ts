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
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { ComboSlotSelectionDto } from './combo-slot-selection.dto';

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

  @ApiPropertyOptional({ default: 1 })
  @IsOptional()
  @IsInt()
  @Min(1)
  quantity?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  note?: string;

  @ApiPropertyOptional({ type: [String], description: 'DISH only — selected extras' })
  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @IsUUID('4', { each: true })
  extraIds?: string[];

  @ApiPropertyOptional({ type: [ComboSlotSelectionDto], description: 'COMBO only' })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ComboSlotSelectionDto)
  comboSlotSelections?: ComboSlotSelectionDto[];
}

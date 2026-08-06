import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsOptional,
  IsUUID,
  ValidateNested,
} from 'class-validator';

export class ComboSlotDishPickDto {
  @ApiProperty()
  @IsUUID()
  dishId!: string;

  @ApiPropertyOptional({
    type: [String],
    description: 'Extras offered on this dish (from catalog dish.extras)',
  })
  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @IsUUID('all', { each: true })
  extraIds?: string[];
}

export class ComboSlotSelectionDto {
  @ApiProperty()
  @IsUUID()
  comboSlotId!: string;

  @ApiPropertyOptional({
    type: [ComboSlotDishPickDto],
    description:
      'Preferred: one pick per slot quantity, each with optional extraIds. ' +
      'If omitted, dishIds is used (no extras).',
  })
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => ComboSlotDishPickDto)
  picks?: ComboSlotDishPickDto[];

  @ApiPropertyOptional({
    type: [String],
    description: 'Legacy — dish picks without extras. Ignored when picks is set.',
  })
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @IsUUID('all', { each: true })
  dishIds?: string[];
}

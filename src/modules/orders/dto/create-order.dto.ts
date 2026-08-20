import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { AddItemDto, MAX_NOTE_LENGTH } from './add-item.dto';

export class CreateOrderDto {
  /// An order exists because something was ordered. Creating one empty and
  /// filling it afterwards left OPEN orders holding nothing — visible on the
  /// floor plan as an occupied table with no reason. Same shape the tablet's
  /// public order has always used.
  @ApiProperty({ type: [AddItemDto], description: 'At least one item — an order is never empty', maxItems: 100 })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => AddItemDto)
  items!: AddItemDto[];

  @ApiProperty({ enum: ['DINE_IN', 'TAKEAWAY'] })
  @IsIn(['DINE_IN', 'TAKEAWAY'])
  orderType!: 'DINE_IN' | 'TAKEAWAY';

  @ApiPropertyOptional({ description: 'Required for DINE_IN' })
  @IsOptional()
  @IsUUID()
  tableId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(1000)
  guestsCount?: number;

  @ApiPropertyOptional({ maxLength: 50 })
  @IsOptional()
  @IsString()
  @MaxLength(50)
  customerName?: string;

  @ApiPropertyOptional({ maxLength: 20 })
  @IsOptional()
  @IsString()
  @MaxLength(20)
  customerPhone?: string;

  @ApiPropertyOptional({ maxLength: MAX_NOTE_LENGTH })
  @IsOptional()
  @IsString()
  @MaxLength(MAX_NOTE_LENGTH)
  note?: string;
}

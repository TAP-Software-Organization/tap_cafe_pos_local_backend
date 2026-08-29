import { ApiProperty } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, ValidateNested } from 'class-validator';
import { AddItemDto } from './add-item.dto';

/// Several dishes in one request. The waiter builds a tray and sends it once,
/// the same way the table tablet submits a basket — one round trip, and one
/// kitchen ticket instead of one per dish.
export class AddItemsDto {
  @ApiProperty({ type: [AddItemDto], maxItems: 100 })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => AddItemDto)
  items!: AddItemDto[];
}

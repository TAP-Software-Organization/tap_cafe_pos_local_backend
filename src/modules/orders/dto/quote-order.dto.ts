import { ApiProperty } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsIn,
  IsNumber,
  IsOptional,
  IsUUID,
  Min,
  ValidateNested,
} from 'class-validator';
import { AddItemDto } from './add-item.dto';

/// A basket priced without being sent, so the till can show the guest what
/// they will actually be charged.
///
/// Deliberately the same item shape as creating an order: anything the till
/// can send, it can price first, and the two answers come from one engine.
export class QuoteOrderDto {
  @ApiProperty({
    type: [AddItemDto],
    description: 'The basket as it stands — the same items an order would be created with',
    maxItems: 100,
  })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => AddItemDto)
  items!: AddItemDto[];

  @ApiProperty({
    enum: ['DINE_IN', 'TAKEAWAY', 'DELIVERY'],
    required: false,
    description: 'Only delivery adds a fee; anything else prices the food alone',
  })
  @IsOptional()
  @IsIn(['DINE_IN', 'TAKEAWAY', 'DELIVERY'])
  orderType?: 'DINE_IN' | 'TAKEAWAY' | 'DELIVERY';

  @ApiProperty({ required: false, description: 'Charged on top, never discounted' })
  @IsOptional()
  @IsNumber()
  @Min(0)
  deliveryFee?: number;

  /// Which table this would be opened on. Only needed to price a booking:
  /// a table held for a guest carries the branch's table fee, and a basket
  /// that did not know would quote one figure and charge another.
  @ApiProperty({ required: false, description: 'The dine-in table, for the booking fee' })
  @IsOptional()
  @IsUUID()
  tableId?: string;
}

import { ApiProperty } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsUUID,
  ValidateNested,
} from 'class-validator';
import { AddItemDto } from './add-item.dto';

/// A guest tablet's basket, priced before it is sent.
///
/// Only the table and the items: everything else about a guest order is
/// decided by the server, and a tablet that could name its own branch or
/// fee would be a tablet worth lying to the server with.
export class PublicQuoteDto {
  @ApiProperty({ description: 'The table the tablet sits on' })
  @IsUUID()
  tableId!: string;

  @ApiProperty({ type: [AddItemDto], maxItems: 100 })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => AddItemDto)
  items!: AddItemDto[];
}

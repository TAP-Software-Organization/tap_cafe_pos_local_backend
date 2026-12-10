import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsOptional, IsUUID, ValidateNested } from 'class-validator';
import { AddItemDto } from '../../orders/dto/add-item.dto';

/// A change to a booking's preorder from the till: dishes to add, lines to
/// take off. A preorder left with no lines is cancelled.
export class PreorderChangeDto {
  @ApiPropertyOptional({ type: [AddItemDto], maxItems: 100 })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => AddItemDto)
  add?: AddItemDto[];

  @ApiPropertyOptional({ type: [String], maxItems: 100 })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @IsUUID('all', { each: true })
  remove?: string[];
}

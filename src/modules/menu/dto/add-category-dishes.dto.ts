import { ApiProperty } from '@nestjs/swagger';
import { ArrayMinSize, ArrayUnique, IsArray, IsUUID } from 'class-validator';

export class AddCategoryDishesDto {
  @ApiProperty({
    type: [String],
    description: 'Dishes to add to this category — existing links are kept; duplicates are ignored',
  })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayUnique()
  @IsUUID('all', { each: true })
  dishIds!: string[];
}

import { ApiProperty } from '@nestjs/swagger';
import { ArrayMinSize, ArrayUnique, IsArray, IsUUID } from 'class-validator';

export class AddDishCategoriesDto {
  @ApiProperty({
    type: [String],
    description: 'Categories to add — existing links are kept; duplicates are ignored',
  })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayUnique()
  @IsUUID('all', { each: true })
  categoryIds!: string[];
}

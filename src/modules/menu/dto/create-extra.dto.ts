import { ApiPropertyOptional, ApiProperty } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayNotEmpty,
  IsArray,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import { RecipeLineDto } from '../../stock/dto/stock-catalog.dto';

export class CreateExtraDto {
  @ApiProperty({ maxLength: 50, description: 'Required base translation' })
  @IsString()
  @MaxLength(50)
  nameEn!: string;

  @ApiPropertyOptional({ maxLength: 50 })
  @IsOptional()
  @IsString()
  @MaxLength(50)
  nameRu?: string;

  @ApiPropertyOptional({ maxLength: 50 })
  @IsOptional()
  @IsString()
  @MaxLength(50)
  nameTm?: string;

  @ApiPropertyOptional({ default: 0, description: 'Can be negative' })
  @IsOptional()
  @IsNumber()
  priceDelta?: number;

  @ApiPropertyOptional({
    type: [RecipeLineDto],
    description:
      'What one of these takes off the shelf. Required where the branch ' +
      'keeps stock: an extra deducts the same way a dish does — a shot of ' +
      'syrup, a slice of cheese — and one created without a card sells ' +
      'without ever being deducted.',
  })
  // Обязателен ровно там, где филиал ведёт склад; это проверяет служба,
  // потому что здесь неизвестно, о каком филиале речь.
  @IsOptional()
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => RecipeLineDto)
  recipe?: RecipeLineDto[];
}

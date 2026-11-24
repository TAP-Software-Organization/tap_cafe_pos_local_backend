import { ApiPropertyOptional, ApiProperty } from '@nestjs/swagger';
import { IsInt, IsOptional, IsString, IsUUID, MaxLength, Min } from 'class-validator';

export class CreateCategoryDto {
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

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  parentCategoryId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  imageId?: string;

  /// Второй кадр — широкий, для планшета. Гостевой сайт рисует блюдо в
  /// квадрате, планшет — в той форме, какой кафе сняло меню. Пусто —
  /// планшету достаётся квадратный.
  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  imageWideId?: string;

  @ApiPropertyOptional({ default: 0 })
  @IsOptional()
  @IsInt()
  @Min(0)
  sortOrder?: number;
}

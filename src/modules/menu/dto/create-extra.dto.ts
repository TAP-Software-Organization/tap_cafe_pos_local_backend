import { ApiPropertyOptional, ApiProperty } from '@nestjs/swagger';
import { IsNumber, IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';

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

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  imageId?: string;
}

import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsInt, IsNumber, IsOptional, IsUUID, Max, Min } from 'class-validator';

export class PromotionTargetDto {
  @ApiProperty({ enum: ['APPLIES', 'BUY', 'GET'] })
  @IsIn(['APPLIES', 'BUY', 'GET'])
  role!: 'APPLIES' | 'BUY' | 'GET';

  @ApiPropertyOptional({ description: 'Exactly one of dishId/categoryId/comboId must be set' })
  @IsOptional()
  @IsUUID()
  dishId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  categoryId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  comboId?: string;

  @ApiPropertyOptional({ default: 1, description: 'BUY: units required. GET: units rewarded.' })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(999)
  quantity?: number;

  @ApiPropertyOptional({ description: 'GET only — 100 = free, 50 = half price', minimum: 0, maximum: 100 })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(100)
  discountPercent?: number;
}

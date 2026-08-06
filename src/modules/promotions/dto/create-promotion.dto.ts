import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsISO8601,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { PromotionTargetDto } from './promotion-target.dto';

export class CreatePromotionDto {
  @ApiProperty({ maxLength: 50 })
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

  @ApiProperty({ enum: ['PERCENT_OFF', 'FIXED_OFF', 'FIXED_PRICE', 'BUY_X_GET_Y'] })
  @IsIn(['PERCENT_OFF', 'FIXED_OFF', 'FIXED_PRICE', 'BUY_X_GET_Y'])
  type!: 'PERCENT_OFF' | 'FIXED_OFF' | 'FIXED_PRICE' | 'BUY_X_GET_Y';

  @ApiPropertyOptional({ enum: ['ORDER', 'ITEMS'], default: 'ITEMS' })
  @IsOptional()
  @IsIn(['ORDER', 'ITEMS'])
  scope?: 'ORDER' | 'ITEMS';

  @ApiPropertyOptional({ description: 'PERCENT_OFF only', minimum: 0, maximum: 100 })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(100)
  percent?: number;

  @ApiPropertyOptional({ description: 'FIXED_OFF (money off) or FIXED_PRICE (new unit price)', minimum: 0 })
  @IsOptional()
  @IsNumber()
  @Min(0)
  amount?: number;

  @ApiPropertyOptional({ description: 'Cap for PERCENT_OFF', minimum: 0 })
  @IsOptional()
  @IsNumber()
  @Min(0)
  maxDiscountAmount?: number;

  @ApiPropertyOptional({ description: 'BUY_X_GET_Y — cap on reward sets per order', minimum: 1 })
  @IsOptional()
  @IsInt()
  @Min(1)
  maxRewardSets?: number;

  @ApiPropertyOptional({ description: 'ISO 8601 start of the active window' })
  @IsOptional()
  @IsISO8601()
  startsAt?: string;

  @ApiPropertyOptional({ description: 'ISO 8601 end of the active window' })
  @IsOptional()
  @IsISO8601()
  endsAt?: string;

  @ApiPropertyOptional({ description: 'ISO weekdays 1=Mon..7=Sun. Empty = every day.', type: [Number] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(7)
  @IsInt({ each: true })
  @Min(1, { each: true })
  @Max(7, { each: true })
  daysOfWeek?: number[];

  @ApiPropertyOptional({ description: 'Minutes from midnight 0..1439', minimum: 0, maximum: 1439 })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(1439)
  timeFromMinutes?: number;

  @ApiPropertyOptional({ description: 'Minutes from midnight 0..1439 (from>to wraps past midnight)', minimum: 0, maximum: 1439 })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(1439)
  timeToMinutes?: number;

  @ApiPropertyOptional({ minimum: 0 })
  @IsOptional()
  @IsNumber()
  @Min(0)
  minOrderAmount?: number;

  @ApiPropertyOptional({ description: 'Global usage cap. Omit for unlimited.', minimum: 1 })
  @IsOptional()
  @IsInt()
  @Min(1)
  maxUses?: number;

  @ApiPropertyOptional({ default: 0 })
  @IsOptional()
  @IsInt()
  priority?: number;

  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @IsBoolean()
  isExclusive?: boolean;

  @ApiPropertyOptional({ default: true })
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @ApiPropertyOptional({ type: [PromotionTargetDto], description: 'Required for ITEMS-scope and BUY_X_GET_Y promotions' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => PromotionTargetDto)
  targets?: PromotionTargetDto[];
}

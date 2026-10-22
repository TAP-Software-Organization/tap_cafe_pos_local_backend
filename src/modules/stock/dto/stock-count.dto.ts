import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsEnum,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

/** Why the shelf and the books disagreed. Mirrors StockCountReason. */
export enum CountReasonDto {
  MISPOSTED = 'MISPOSTED',
  SHRINKAGE = 'SHRINKAGE',
  SPOILED = 'SPOILED',
  BROKEN = 'BROKEN',
  OTHER = 'OTHER',
}

export class StartCountDto {
  @ApiPropertyOptional({ description: 'Count one place; leave it out to count the whole branch' })
  @IsOptional()
  @IsUUID()
  storagePlaceId?: string;

  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(400) note?: string;
}

export class CountLineDto {
  @ApiProperty() @IsUUID() productId!: string;

  @ApiProperty({ description: 'What was actually found, in the product’s base unit' })
  @IsNumber()
  @Min(0)
  countedQty!: number;

  @ApiPropertyOptional({ enum: CountReasonDto, description: 'Required once the line differs' })
  @IsOptional()
  @IsEnum(CountReasonDto)
  reason?: CountReasonDto;

  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(400) note?: string;
}

/**
 * The whole sheet, every time.
 *
 * A till that was offline sends what it has without working out what the box
 * already knows, and a half-saved sheet cannot leave a product counted twice.
 */
export class SaveCountDto {
  @ApiProperty({ type: [CountLineDto] })
  @IsArray()
  @ArrayMaxSize(1000)
  @ValidateNested({ each: true })
  @Type(() => CountLineDto)
  lines!: CountLineDto[];
}

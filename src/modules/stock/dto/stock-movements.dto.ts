import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsEnum, IsISO8601, IsInt, IsOptional, IsUUID, Max, Min } from 'class-validator';
import { Type } from 'class-transformer';

/// Why stock moved. Mirrors StockMoveReason, so the till can offer the same
/// nine words the ledger actually stores.
export enum MoveReasonDto {
  PURCHASE = 'PURCHASE',
  SALE = 'SALE',
  SALE_RETURN = 'SALE_RETURN',
  PRODUCTION_OUT = 'PRODUCTION_OUT',
  PRODUCTION_IN = 'PRODUCTION_IN',
  WASTE = 'WASTE',
  TRANSFER_OUT = 'TRANSFER_OUT',
  TRANSFER_IN = 'TRANSFER_IN',
  COUNT_ADJ = 'COUNT_ADJ',
}

/// What a person asks the ledger when a number looks wrong.
///
/// Every field is optional: with none of them this is «everything that moved
/// here lately», which is the report, and with `productId` it is one
/// ingredient's life, which is the screen.
/// Почему списали. Зеркало StockWasteReason: касса фильтрует теми же
/// четырьмя словами, какими списание и записано.
export enum WasteReasonDto {
  SPOILED = 'SPOILED',
  EXPIRED = 'EXPIRED',
  BROKEN = 'BROKEN',
  OTHER = 'OTHER',
}

export class MovementQueryDto {
  @ApiPropertyOptional({ description: 'One ingredient, rather than all of them' })
  @IsOptional()
  @IsUUID()
  productId?: string;

  @ApiPropertyOptional({ description: 'One storage place, rather than every place this person holds' })
  @IsOptional()
  @IsUUID()
  storagePlaceId?: string;

  @ApiPropertyOptional({ enum: MoveReasonDto })
  @IsOptional()
  @IsEnum(MoveReasonDto)
  reason?: MoveReasonDto;

  @ApiPropertyOptional({ enum: WasteReasonDto, description: 'Почему списали — только для списаний' })
  @IsOptional()
  @IsEnum(WasteReasonDto)
  wasteReason?: WasteReasonDto;

  @ApiPropertyOptional({ description: 'From this moment, by when it happened' })
  @IsOptional()
  @IsISO8601()
  from?: string;

  @ApiPropertyOptional({ description: 'Up to this moment, by when it happened' })
  @IsOptional()
  @IsISO8601()
  to?: string;

  @ApiPropertyOptional({ default: 100, maximum: 500 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(500)
  take?: number;

  @ApiPropertyOptional({ default: 0 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  skip?: number;
}

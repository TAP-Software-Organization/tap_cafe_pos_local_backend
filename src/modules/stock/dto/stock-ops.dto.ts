import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsEnum, IsNumber, IsOptional, IsString, IsUUID, MaxLength, Min } from 'class-validator';

/// Why stock was written off. Mirrors StockWasteReason.
export enum WasteReasonDto {
  SPOILED = 'SPOILED',
  EXPIRED = 'EXPIRED',
  BROKEN = 'BROKEN',
  OTHER = 'OTHER',
}

/// Something is gone and nobody sold it.
export class WriteOffDto {
  @ApiProperty() @IsUUID() productId!: string;

  @ApiProperty({ description: 'In the product’s base unit' })
  @IsNumber()
  @Min(0.000001)
  quantity!: number;

  @ApiProperty({ enum: WasteReasonDto })
  @IsEnum(WasteReasonDto)
  reason!: WasteReasonDto;

  @ApiPropertyOptional({ description: 'Where it was; the branch default when absent' })
  @IsOptional()
  @IsUUID()
  storagePlaceId?: string;

  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(400) note?: string;
}

/// Stock moving from one place in the branch to another.
export class TransferDto {
  @ApiProperty() @IsUUID() productId!: string;

  @ApiProperty({ description: 'In the product’s base unit' })
  @IsNumber()
  @Min(0.000001)
  quantity!: number;

  @ApiProperty() @IsUUID() fromPlaceId!: string;
  @ApiProperty() @IsUUID() toPlaceId!: string;

  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(400) note?: string;
}

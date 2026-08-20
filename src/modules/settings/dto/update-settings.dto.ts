import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsInt, IsNumber, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';

export class UpdateBranchSettingsDto {
  /// Added to every bill on top of what was ordered, after any discount:
  /// a 200-manat order at 10% is charged 220. Null or 0 turns it off.
  @ApiPropertyOptional({ description: 'Service charge, percent of the post-discount amount', minimum: 0, maximum: 100 })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(100)
  serviceTaxPercent?: number;

  @ApiPropertyOptional({ description: 'Cap on total promotion discount per order, percent', minimum: 0, maximum: 100 })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(100)
  maxOrderDiscountPercent?: number;

  @ApiPropertyOptional({ description: 'Where receipts print. Null = no receipt printer.' })
  @IsOptional()
  @IsString()
  @MaxLength(45)
  receiptPrinterIp?: string | null;

  @ApiPropertyOptional({ minimum: 1, maximum: 65535 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(65535)
  receiptPrinterPort?: number;
}

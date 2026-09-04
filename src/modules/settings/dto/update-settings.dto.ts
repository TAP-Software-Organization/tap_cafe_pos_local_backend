import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsIP,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  Max,
  Min,
} from 'class-validator';
import { blankToNull } from '../../../common/utils/dto-transforms';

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

  @ApiPropertyOptional({ description: 'Where receipts print. Blank or null = no receipt printer.' })
  @Transform(blankToNull)
  @IsOptional()
  @IsIP(4)
  receiptPrinterIp?: string | null;

  @ApiPropertyOptional({ minimum: 1, maximum: 65535 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(65535)
  receiptPrinterPort?: number;

  @ApiPropertyOptional({ enum: ['en', 'ru', 'tm'], default: 'en' })
  @IsOptional()
  @IsIn(['en', 'ru', 'tm'])
  receiptPrinterLanguage?: string;
}

import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsIP,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';
import { blankToNull, trimmed } from '../../../common/utils/dto-transforms';

export class CreateReceiptPrinterDto {
  @ApiProperty({ example: 'Касса 2', maxLength: 50 })
  @Transform(trimmed)
  @IsString()
  @IsNotEmpty()
  @MaxLength(50)
  name!: string;

  @ApiPropertyOptional({ example: '192.168.1.100', nullable: true })
  @IsOptional()
  @Transform(blankToNull)
  @ValidateIf((_, v) => v !== null)
  @IsIP()
  printerIp?: string | null;

  @ApiPropertyOptional({ default: 9100 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(65535)
  printerPort?: number;

  @ApiPropertyOptional({ enum: ['xprinter', 'zywell'], default: 'xprinter' })
  @IsOptional()
  @IsIn(['xprinter', 'zywell'])
  printerModel?: string;

  @ApiPropertyOptional({ enum: [80, 58], default: 80 })
  @IsOptional()
  @IsIn([80, 58])
  paperWidth?: number;

  @ApiPropertyOptional({ enum: ['en', 'ru', 'tm'], default: 'ru' })
  @IsOptional()
  @IsIn(['en', 'ru', 'tm'])
  language?: string;

  @ApiPropertyOptional({ description: 'The courier slip of a delivery prints here', default: false })
  @IsOptional()
  @IsBoolean()
  isCourier?: boolean;

  @ApiPropertyOptional({ default: true })
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

export class UpdateReceiptPrinterDto {
  @ApiPropertyOptional({ maxLength: 50 })
  @IsOptional()
  @Transform(trimmed)
  @IsString()
  @IsNotEmpty()
  @MaxLength(50)
  name?: string;

  @ApiPropertyOptional({ nullable: true })
  @IsOptional()
  @Transform(blankToNull)
  @ValidateIf((_, v) => v !== null)
  @IsIP()
  printerIp?: string | null;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(65535)
  printerPort?: number;

  @ApiPropertyOptional({ enum: ['xprinter', 'zywell'] })
  @IsOptional()
  @IsIn(['xprinter', 'zywell'])
  printerModel?: string;

  @ApiPropertyOptional({ enum: [80, 58] })
  @IsOptional()
  @IsIn([80, 58])
  paperWidth?: number;

  @ApiPropertyOptional({ enum: ['en', 'ru', 'tm'] })
  @IsOptional()
  @IsIn(['en', 'ru', 'tm'])
  language?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  isCourier?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

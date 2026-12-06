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
} from 'class-validator';
import { blankToNull, trimmed } from '../../../common/utils/dto-transforms';

export class CreateStationDto {
  @ApiProperty({ maxLength: 50 })
  @Transform(trimmed)
  @IsString()
  @IsNotEmpty({ message: 'name should not be empty' })
  @MaxLength(50)
  name!: string;

  @ApiPropertyOptional({ description: 'LAN IP of the ESC/POS printer for this station' })
  @Transform(blankToNull)
  @IsOptional()
  @IsIP(4)
  printerIp?: string | null;

  @ApiPropertyOptional({ default: 9100, minimum: 1, maximum: 65535 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(65535)
  printerPort?: number;

  @ApiPropertyOptional({ default: true })
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @ApiPropertyOptional({ enum: ['en', 'ru', 'tm'], default: 'en' })
  @IsOptional()
  @IsIn(['en', 'ru', 'tm'])
  language?: string;

  @ApiPropertyOptional({
    enum: ['PRINTER', 'SCREEN', 'BOTH'],
    default: 'PRINTER',
    description: 'Where this station takes its tickets: paper, a tablet, or both',
  })
  @IsOptional()
  @IsIn(['PRINTER', 'SCREEN', 'BOTH'])
  ticketMode?: 'PRINTER' | 'SCREEN' | 'BOTH';

  @ApiPropertyOptional({
    enum: [80, 58],
    default: 80,
    description: 'Paper the printer takes, in mm. 58 lays tickets out on 32 columns, 80 on 48',
  })
  @IsOptional()
  @IsIn([80, 58])
  paperWidth?: number;

  @ApiPropertyOptional({
    enum: ['xprinter', 'zywell'],
    default: 'xprinter',
    description: 'Make of the printer. Zywell numbers its code pages differently from Xprinter',
  })
  @IsOptional()
  @IsIn(['xprinter', 'zywell'])
  printerModel?: string;

  @ApiPropertyOptional({
    default: false,
    description: 'Pass station: gets every dish of the order, whatever station cooks it',
  })
  @IsOptional()
  @IsBoolean()
  printsAll?: boolean;

  @ApiPropertyOptional({
    default: false,
    description: 'Bar: lines only this kind of station makes do not print on the pass',
  })
  @IsOptional()
  @IsBoolean()
  isBar?: boolean;
}

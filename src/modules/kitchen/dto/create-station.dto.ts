import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsInt, IsOptional, IsString, MaxLength, Min } from 'class-validator';

export class CreateStationDto {
  @ApiProperty({ maxLength: 50 })
  @IsString()
  @MaxLength(50)
  name!: string;

  @ApiPropertyOptional({ description: 'LAN IP of the ESC/POS printer for this station' })
  @IsOptional()
  @IsString()
  printerIp?: string;

  @ApiPropertyOptional({ default: 9100 })
  @IsOptional()
  @IsInt()
  @Min(1)
  printerPort?: number;
}

import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsInt, IsOptional, IsString, IsUUID, MaxLength, Min } from 'class-validator';

export class UpdateTableDto {
  @ApiPropertyOptional({ maxLength: 50 })
  @IsOptional()
  @IsString()
  @MaxLength(50)
  name?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  parentTableId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(1)
  maxPeople?: number;

  /// Стол продаётся часами и только часами — бильярд, приставка, караоке.
  /// Еду в его счёт пробить нельзя: она идёт на соседний столик.
  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @IsBoolean()
  timeOnly?: boolean;
}

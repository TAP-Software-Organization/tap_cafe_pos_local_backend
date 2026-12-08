import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsNumber, IsOptional, IsString, Max, Min } from 'class-validator';

export class CloseShiftDto {
  @ApiProperty({ minimum: 0 })
  @IsNumber()
  @Min(0)
  closingCash!: number;

  /// Итог терминала за смену, который пересчитал кассир (сверка смены,
  /// 9 Dec 2026). Необязателен: касса без карт и старая касса его не шлют,
  /// и тогда разницы по карте нет.
  @ApiPropertyOptional({ minimum: 0 })
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(99_999_999)
  countedCard?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  notes?: string;
}

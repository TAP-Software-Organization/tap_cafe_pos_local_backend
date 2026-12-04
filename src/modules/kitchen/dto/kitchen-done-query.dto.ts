import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type, Transform } from 'class-transformer';
import { IsInt, IsOptional, IsUUID, Max, Min, IsBoolean } from 'class-validator';

/// What a station finished and the floor carried away.
export class KitchenDoneQueryDto {
  @ApiPropertyOptional({ description: "Only this station's share" })
  @IsOptional()
  @IsUUID()
  stationId?: string;

  /// A cook looking for a mistake is looking for a recent one. The cap keeps
  /// a quiet screen from pulling a whole shift down the wire.
  @ApiPropertyOptional({ minimum: 1, maximum: 50, default: 20 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  limit?: number;

  /// Also the lines this station gets on paper as a dish's extra station
  /// (card #176), marked `viewOnly`: their main station says when they are
  /// ready. Off by default, so a kitchen screen from before #176 never sees a
  /// line it could mark ready for somebody else.
  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @Transform(({ value }) => value === true || value === 'true' || value === '1')
  @IsBoolean()
  includeShared?: boolean;
}

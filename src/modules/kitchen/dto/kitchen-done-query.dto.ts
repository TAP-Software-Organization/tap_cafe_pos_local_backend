import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsInt, IsOptional, IsUUID, Max, Min } from 'class-validator';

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
}

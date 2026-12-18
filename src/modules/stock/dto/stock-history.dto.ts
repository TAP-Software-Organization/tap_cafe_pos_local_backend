import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsISO8601, IsInt, IsOptional, IsUUID, Max, Min } from 'class-validator';
import { Type } from 'class-transformer';

/// Что человек спрашивает у истории приходов (Расул, 18 дек 2026).
///
/// Пятьдесят последних накладных отвечают на «что привозили на неделе» и
/// молчат на «что брали у этого поставщика в ноябре». Каждое поле
/// необязательно: без них это прежний список, новейшие сверху.
export class InvoiceQueryDto {
  @ApiPropertyOptional({ description: 'Один поставщик, а не все' })
  @IsOptional()
  @IsUUID()
  supplierId?: string;

  @ApiPropertyOptional({ description: 'Один склад, а не все, что человеку видны' })
  @IsOptional()
  @IsUUID()
  storagePlaceId?: string;

  @ApiPropertyOptional({ description: 'С этого момента, по дате накладной' })
  @IsOptional()
  @IsISO8601()
  from?: string;

  @ApiPropertyOptional({ description: 'По этот момент, по дате накладной' })
  @IsOptional()
  @IsISO8601()
  to?: string;

  @ApiPropertyOptional({ default: 50, maximum: 200 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  take?: number;

  @ApiPropertyOptional({ default: 0 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  skip?: number;
}

/// То же самое для инвентаризаций: период и склад.
export class CountQueryDto {
  @ApiPropertyOptional({ description: 'Один склад, а не все, что человеку видны' })
  @IsOptional()
  @IsUUID()
  storagePlaceId?: string;

  @ApiPropertyOptional({ description: 'С этого момента, по дате пересчёта' })
  @IsOptional()
  @IsISO8601()
  from?: string;

  @ApiPropertyOptional({ description: 'По этот момент, по дате пересчёта' })
  @IsOptional()
  @IsISO8601()
  to?: string;

  @ApiPropertyOptional({ default: 50, maximum: 200 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  take?: number;

  @ApiPropertyOptional({ default: 0 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  skip?: number;
}

import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { IsIn, IsInt, IsNumber, IsOptional, IsString, IsUUID, Max, MaxLength, Min, MinLength } from 'class-validator';

/// Статусы перевода (CHECK cash_transfers_status_check — одинаков в обеих базах).
export const CASH_TRANSFER_STATUSES = ['PENDING', 'ACCEPTED', 'REJECTED', 'CANCELLED'] as const;
export type CashTransferStatus = (typeof CASH_TRANSFER_STATUSES)[number];

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

/// POST /cash-desks/transfers — отдать деньги из одной кассы в другую.
/// Без кассы (null / нет поля) — ящик открытой смены.
export class CreateCashTransferDto {
  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID()
  id?: string;

  @ApiPropertyOptional({ format: 'uuid', description: 'Откуда; пусто — ящик смены' })
  @IsOptional()
  @IsUUID()
  fromDeskId?: string | null;

  @ApiPropertyOptional({ format: 'uuid', description: 'Куда; пусто — ящик смены' })
  @IsOptional()
  @IsUUID()
  toDeskId?: string | null;

  @ApiProperty({ minimum: 0.01 })
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(99_999_999)
  amount!: number;

  @ApiPropertyOptional({ maxLength: 500 })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(500)
  comment?: string;
}

/// POST /cash-desks/transfers/:id/(accept|reject|cancel)
export class DecideCashTransferDto {
  @ApiPropertyOptional({ maxLength: 500 })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MinLength(0)
  @MaxLength(500)
  comment?: string;
}

/// GET /cash-desks/transfers
export class CashTransferQueryDto {
  @ApiPropertyOptional({ enum: CASH_TRANSFER_STATUSES })
  @IsOptional()
  @IsIn(CASH_TRANSFER_STATUSES)
  status?: CashTransferStatus;

  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID()
  deskId?: string;

  @ApiPropertyOptional({ minimum: 1, maximum: 500 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(500)
  limit?: number;
}

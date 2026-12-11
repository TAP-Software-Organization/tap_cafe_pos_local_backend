import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

/// The kinds the table takes (CHECK cash_movements_type_check — the same
/// list on the cloud). A new kind is a CHECK change in both repos first.
export const CASH_MOVEMENT_TYPES = ['EXPENSE', 'SALARY_ADVANCE', 'CASH_IN', 'CASH_OUT'] as const;
export type CashMovementType = (typeof CASH_MOVEMENT_TYPES)[number];

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

/// POST /cash-movements — money out of the drawer or into it, not for an order.
export class CreateCashMovementDto {
  /// Chosen by the till, so a retry after a dropped connection lands on the
  /// same row instead of taking the money out twice.
  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID()
  id?: string;

  @ApiProperty({ enum: CASH_MOVEMENT_TYPES })
  @IsIn(CASH_MOVEMENT_TYPES)
  type!: CashMovementType;

  /// Always positive: the kind says which way the money goes.
  @ApiProperty({ minimum: 0.01 })
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(99_999_999)
  amount!: number;

  /// Required: what the money went on, or why it came in.
  @ApiProperty({ maxLength: 500 })
  @Transform(trim)
  @IsString()
  @MinLength(1)
  @MaxLength(500)
  comment!: string;

  /// An expense category of the cloud's «Бухгалтерия». Kept on EXPENSE only.
  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID()
  categoryId?: string;

  /// Who got the advance. Required for SALARY_ADVANCE.
  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID()
  staffId?: string;

  /// Из какой кассы (11 дек 2026). Пусто — ящик открытой смены, как раньше.
  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID()
  cashDeskId?: string | null;
}

/// POST /cash-movements/:id/reverse — the correction of a mistake.
export class ReverseCashMovementDto {
  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID()
  id?: string;

  @ApiProperty({ maxLength: 500 })
  @Transform(trim)
  @IsString()
  @MinLength(1)
  @MaxLength(500)
  comment!: string;
}

/// GET /cash-movements — the open shift's by default.
export class CashMovementQueryDto {
  @ApiPropertyOptional({ format: 'uuid', description: 'A shift; the open one when left out' })
  @IsOptional()
  @IsUUID()
  shiftId?: string;

  @ApiPropertyOptional({ description: 'ISO time; with `to`, every shift in the window' })
  @IsOptional()
  @IsString()
  from?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  to?: string;

  @ApiPropertyOptional({ enum: CASH_MOVEMENT_TYPES })
  @IsOptional()
  @IsIn(CASH_MOVEMENT_TYPES)
  type?: CashMovementType;

  /// Движения одной кассы (11 дек 2026), за всё время или в окне from/to.
  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID()
  cashDeskId?: string;

  @ApiPropertyOptional({ minimum: 1, maximum: 500 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(500)
  limit?: number;
}

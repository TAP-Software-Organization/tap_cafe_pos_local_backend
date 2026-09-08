import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  IsDateString,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { blankToNull, trimmed } from '../../../common/utils/dto-transforms';

export const RESERVATION_STATUSES = [
  'PENDING',
  'CONFIRMED',
  'SEATED',
  'COMPLETED',
  'CANCELLED',
  'NO_SHOW',
] as const;

export type ReservationStatus = (typeof RESERVATION_STATUSES)[number];

/// A booking taken at the till — someone rang the cafe.
export class CreateReservationDto {
  @ApiProperty({ maxLength: 50 })
  @Transform(trimmed)
  @IsString()
  @IsNotEmpty({ message: 'customerName should not be empty' })
  @MaxLength(50)
  customerName!: string;

  @ApiProperty({ maxLength: 20 })
  @Transform(trimmed)
  @IsString()
  @IsNotEmpty({ message: 'customerPhone should not be empty' })
  @MaxLength(20)
  customerPhone!: string;

  @ApiProperty({ description: 'When the guests are coming, as an ISO instant' })
  @IsDateString()
  reservedFor!: string;

  @ApiPropertyOptional({ default: 2, minimum: 1, maximum: 100 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  guestsCount?: number;

  @ApiPropertyOptional({ default: 90, minimum: 15, maximum: 720 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(15)
  @Max(720)
  durationMinutes?: number;

  @ApiPropertyOptional({ description: 'Left unset until the floor picks a table' })
  @Transform(blankToNull)
  @IsOptional()
  @IsUUID()
  tableId?: string | null;

  @ApiPropertyOptional({ maxLength: 500 })
  @Transform(blankToNull)
  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string | null;
}

/// Changing a booking that is already in the book: the table it sits at, when
/// it is for, how many are coming.
export class UpdateReservationDto {
  @ApiPropertyOptional()
  @Transform(blankToNull)
  @IsOptional()
  @IsUUID()
  tableId?: string | null;

  @ApiPropertyOptional()
  @IsOptional()
  @IsDateString()
  reservedFor?: string;

  @ApiPropertyOptional({ minimum: 1, maximum: 100 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  guestsCount?: number;

  @ApiPropertyOptional({ minimum: 15, maximum: 720 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(15)
  @Max(720)
  durationMinutes?: number;

  @ApiPropertyOptional({ maxLength: 50 })
  @Transform(trimmed)
  @IsOptional()
  @IsString()
  @MaxLength(50)
  customerName?: string;

  @ApiPropertyOptional({ maxLength: 20 })
  @Transform(trimmed)
  @IsOptional()
  @IsString()
  @MaxLength(20)
  customerPhone?: string;

  @ApiPropertyOptional({ maxLength: 500 })
  @Transform(blankToNull)
  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string | null;
}

/// Turning a booking down, or writing off one nobody came to.
export class CancelReservationDto {
  @ApiPropertyOptional({
    maxLength: 200,
    description: 'Kept with the booking so the till can say why when the guest calls back',
  })
  @Transform(blankToNull)
  @IsOptional()
  @IsString()
  @MaxLength(200)
  reason?: string | null;
}

export class ReservationQueryDto {
  @ApiPropertyOptional({ description: 'From this instant (default: the start of today)' })
  @IsOptional()
  @IsDateString()
  from?: string;

  @ApiPropertyOptional({ description: 'Up to this instant' })
  @IsOptional()
  @IsDateString()
  to?: string;

  @ApiPropertyOptional({ enum: RESERVATION_STATUSES })
  @IsOptional()
  @IsIn(RESERVATION_STATUSES)
  status?: ReservationStatus;
}

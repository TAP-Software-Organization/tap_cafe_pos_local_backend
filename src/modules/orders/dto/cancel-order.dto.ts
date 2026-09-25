import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsString, MaxLength, MinLength } from 'class-validator';

export class CancelOrderDto {
  /// Why the order came off, in the words of whoever took it off.
  ///
  /// Kept on the order as `cancelledReason` and printed on the kitchen's
  /// cancel ticket, so it is read by someone later — it is the only record
  /// of what happened.
  ///
  /// Trimmed before it is measured: `MinLength(1)` alone counts a string of
  /// spaces as a reason, and a client that does not trim could cancel an
  /// order with nothing written on it.
  @ApiProperty({ minLength: 1, maxLength: 250 })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MinLength(1)
  @MaxLength(250)
  reason!: string;
}

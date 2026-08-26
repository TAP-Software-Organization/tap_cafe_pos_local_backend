import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsIn, IsOptional, IsString, MaxLength } from 'class-validator';

export const CANCEL_REASONS = [
  'GUEST_CHANGED_MIND',
  'TOO_SLOW',
  'WRONG_ITEM',
  'QUALITY',
  'OUT_OF_STOCK',
  'OTHER',
] as const;

export type CancelReason = (typeof CANCEL_REASONS)[number];

/// A waiter asking for a line to come off. No money decision here — that is
/// the cashier's, in [SettleItemCancelDto].
export class RequestItemCancelDto {
  @ApiProperty({ enum: CANCEL_REASONS })
  @IsIn(CANCEL_REASONS)
  reason!: CancelReason;

  @ApiPropertyOptional({ maxLength: 250 })
  @IsOptional()
  @IsString()
  @MaxLength(250)
  note?: string;
}

/// The cashier settling a refusal.
export class SettleItemCancelDto {
  @ApiProperty({
    description:
      'Whether the guest still pays for this line. A dish that was already ' +
      'made and then refused is not automatically free.',
  })
  @IsBoolean()
  chargeGuest!: boolean;

  @ApiPropertyOptional({
    enum: CANCEL_REASONS,
    description: 'Overrides the reason the waiter gave, when they disagree.',
  })
  @IsOptional()
  @IsIn(CANCEL_REASONS)
  reason?: CancelReason;

  @ApiPropertyOptional({ maxLength: 250 })
  @IsOptional()
  @IsString()
  @MaxLength(250)
  note?: string;
}

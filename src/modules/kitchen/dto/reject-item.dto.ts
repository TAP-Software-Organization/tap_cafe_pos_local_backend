import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';
import { trimmed } from '../../../common/utils/dto-transforms';

/// Why the kitchen cannot make this dish.
///
/// A subset of the order's cancellation reasons: the kitchen refuses because
/// it has run out, because what came up was not good enough to send, or for
/// something it has to type out. "The guest changed their mind" is not a
/// sentence the kitchen gets to say.
export const KITCHEN_REJECT_REASONS = ['OUT_OF_STOCK', 'QUALITY', 'OTHER'] as const;

export type KitchenRejectReason = (typeof KITCHEN_REJECT_REASONS)[number];

/// It goes to the cashier as a cancellation request, not as a cancellation:
/// taking a dish off the bill is a money decision, and the kitchen is not
/// where money is decided.
export class RejectItemDto {
  @ApiProperty({ enum: KITCHEN_REJECT_REASONS })
  @IsIn(KITCHEN_REJECT_REASONS)
  reason!: KitchenRejectReason;

  @ApiPropertyOptional({ maxLength: 250, example: 'No trout left' })
  @Transform(trimmed)
  @IsOptional()
  @IsString()
  @MaxLength(250)
  note?: string;
}

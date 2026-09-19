import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';

/// ASSIGNED is not here: a run enters that state by being assigned, not by
/// being moved back into it.
export const DELIVERY_MOVES = ['PICKED_UP', 'DELIVERED', 'FAILED'] as const;
export type DeliveryMove = (typeof DELIVERY_MOVES)[number];

export class DeliveryStatusDto {
  @ApiProperty({ enum: DELIVERY_MOVES })
  @IsIn(DELIVERY_MOVES)
  status!: DeliveryMove;

  @ApiPropertyOptional({
    maxLength: 250,
    description: 'Why it did not arrive. Required when the status is FAILED.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(250)
  failReason?: string;
}

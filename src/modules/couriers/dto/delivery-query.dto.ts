import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional, IsUUID } from 'class-validator';

export const DELIVERY_STATUSES = [
  'ASSIGNED',
  'PICKED_UP',
  'DELIVERED',
  'FAILED',
] as const;
export type DeliveryStatusValue = (typeof DELIVERY_STATUSES)[number];

export class DeliveryQueryDto {
  @ApiPropertyOptional({ enum: DELIVERY_STATUSES })
  @IsOptional()
  @IsIn(DELIVERY_STATUSES)
  status?: DeliveryStatusValue;

  @ApiPropertyOptional({ description: 'Only this courier runs.' })
  @IsOptional()
  @IsUUID()
  courierId?: string;

  @ApiPropertyOptional({
    description:
      'Only runs still in the air — ASSIGNED or PICKED_UP. Overrides status when both are given.',
  })
  @IsOptional()
  @IsIn(['true', 'false'])
  active?: 'true' | 'false';
}

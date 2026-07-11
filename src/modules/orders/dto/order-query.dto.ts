import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional } from 'class-validator';

const ORDER_STATUSES = [
  'DRAFT',
  'OPEN',
  'SENT_TO_KITCHEN',
  'COOKING',
  'READY',
  'OUT_FOR_DELIVERY',
  'DELIVERED',
  'PAID',
  'CLOSED',
  'CANCELLED',
] as const;

export class OrderQueryDto {
  @ApiPropertyOptional({ enum: ORDER_STATUSES })
  @IsOptional()
  @IsIn(ORDER_STATUSES)
  status?: (typeof ORDER_STATUSES)[number];
}

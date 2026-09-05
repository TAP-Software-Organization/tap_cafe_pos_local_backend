import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsIn,
  IsISO8601,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

const ORDER_STATUSES = [
  // PENDING was missing, so the one status worth filtering on server-side —
  // guest orders waiting for a waiter — was the one the API rejected.
  'PENDING',
  'OPEN',
  'SENT_TO_KITCHEN',
  'COOKING',
  'READY',
  'OUT_FOR_DELIVERY',
  'DELIVERED',
  'CLOSED',
  'CANCELLED',
] as const;

export const ORDER_TYPES = ['DINE_IN', 'TAKEAWAY', 'DELIVERY'] as const;

export const DEFAULT_ORDER_PAGE_SIZE = 25;
export const MAX_ORDER_PAGE_SIZE = 100;

export class OrderQueryDto {
  @ApiPropertyOptional({ enum: ORDER_STATUSES })
  @IsOptional()
  @IsIn(ORDER_STATUSES)
  status?: (typeof ORDER_STATUSES)[number];

  /// Free text across the things staff actually recognise an order by: its
  /// number, the table it sits on, a dish on it, or the customer's name.
  /// Searching on the server matters now that the list is paged — filtering
  /// the current page only would silently hide matches on every other one.
  @ApiPropertyOptional({ description: 'Order number, table name, dish name, customer or note' })
  @IsOptional()
  @IsString()
  @MaxLength(80)
  search?: string;

  @ApiPropertyOptional({
    description: 'Only orders on this table. The console lists a table\'s bills, ' +
      'and matching on the table name instead would make "Table 1" catch "Table 11".',
  })
  @IsOptional()
  @IsUUID()
  tableId?: string;

  @ApiPropertyOptional({
    enum: ORDER_TYPES,
    description:
      'Only orders of this type. A delivery or a takeaway sits on no table, ' +
      'so filtering by tableId is not a way to reach one.',
  })
  @IsOptional()
  @IsIn(ORDER_TYPES)
  orderType?: (typeof ORDER_TYPES)[number];

  @ApiPropertyOptional({ description: 'Orders created at or after this instant' })
  @IsOptional()
  @IsISO8601()
  dateFrom?: string;

  @ApiPropertyOptional({ description: 'Orders created at or before this instant' })
  @IsOptional()
  @IsISO8601()
  dateTo?: string;

  @ApiPropertyOptional({ default: 1, minimum: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @ApiPropertyOptional({ default: DEFAULT_ORDER_PAGE_SIZE, maximum: MAX_ORDER_PAGE_SIZE })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(MAX_ORDER_PAGE_SIZE)
  limit?: number;
}

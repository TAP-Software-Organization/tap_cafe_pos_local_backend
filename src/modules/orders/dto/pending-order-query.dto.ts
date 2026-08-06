import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsUUID } from 'class-validator';

export class PendingOrderQueryDto {
  @ApiPropertyOptional({ description: 'If set, only PENDING orders for this table' })
  @IsOptional()
  @IsUUID()
  tableId?: string;
}

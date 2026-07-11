import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional } from 'class-validator';

export class KitchenOrderQueryDto {
  @ApiPropertyOptional({ enum: ['SENT_TO_KITCHEN', 'COOKING', 'READY'] })
  @IsOptional()
  @IsIn(['SENT_TO_KITCHEN', 'COOKING', 'READY'])
  status?: 'SENT_TO_KITCHEN' | 'COOKING' | 'READY';
}

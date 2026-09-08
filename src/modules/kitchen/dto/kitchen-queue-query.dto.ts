import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsUUID } from 'class-validator';

export class KitchenQueueQueryDto {
  @ApiPropertyOptional({
    description:
      'Only the work that belongs to this station. Omit on a single-screen kitchen to see every station at once.',
  })
  @IsOptional()
  @IsUUID()
  stationId?: string;
}

import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional, IsUUID } from 'class-validator';

export class TableCallQueryDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  waiterId?: string;

  @ApiPropertyOptional({ enum: ['PENDING', 'ACKNOWLEDGED', 'RESOLVED'] })
  @IsOptional()
  @IsIn(['PENDING', 'ACKNOWLEDGED', 'RESOLVED'])
  status?: 'PENDING' | 'ACKNOWLEDGED' | 'RESOLVED';
}

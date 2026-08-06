import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional, IsUUID } from 'class-validator';

export class TableCallQueryDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  waiterId?: string;

  @ApiPropertyOptional({ enum: ['PENDING', 'RESOLVED'] })
  @IsOptional()
  @IsIn(['PENDING', 'RESOLVED'])
  status?: 'PENDING' | 'RESOLVED';
}

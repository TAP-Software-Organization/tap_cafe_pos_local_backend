import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsUUID } from 'class-validator';

export class TableQueryDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  hallId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  waiterId?: string;
}

import { ApiProperty } from '@nestjs/swagger';
import { IsIn } from 'class-validator';

export class ResolveTableCallDto {
  @ApiProperty({ enum: ['ACKNOWLEDGED', 'RESOLVED'] })
  @IsIn(['ACKNOWLEDGED', 'RESOLVED'])
  status!: 'ACKNOWLEDGED' | 'RESOLVED';
}

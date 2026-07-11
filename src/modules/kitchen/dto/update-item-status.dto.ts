import { ApiProperty } from '@nestjs/swagger';
import { IsIn } from 'class-validator';

export class UpdateItemStatusDto {
  @ApiProperty({ enum: ['PENDING', 'COOKING', 'READY', 'CANCELLED'] })
  @IsIn(['PENDING', 'COOKING', 'READY', 'CANCELLED'])
  status!: 'PENDING' | 'COOKING' | 'READY' | 'CANCELLED';
}

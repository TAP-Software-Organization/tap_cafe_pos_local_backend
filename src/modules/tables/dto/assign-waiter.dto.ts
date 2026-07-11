import { ApiProperty } from '@nestjs/swagger';
import { IsUUID } from 'class-validator';

export class AssignWaiterDto {
  @ApiProperty()
  @IsUUID()
  waiterId!: string;
}

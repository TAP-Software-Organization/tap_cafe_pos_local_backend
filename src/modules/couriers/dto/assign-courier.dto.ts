import { ApiProperty } from '@nestjs/swagger';
import { IsUUID } from 'class-validator';

export class AssignCourierDto {
  @ApiProperty({ description: 'The DELIVERY order to hand over.' })
  @IsUUID()
  orderId!: string;

  @ApiProperty({ description: 'Who takes it. Re-assigning a run that has not left yet is allowed.' })
  @IsUUID()
  courierId!: string;
}

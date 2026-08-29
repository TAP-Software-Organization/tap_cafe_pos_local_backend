import { ApiProperty } from '@nestjs/swagger';
import { IsBoolean } from 'class-validator';

export class SetItemServedDto {
  @ApiProperty({ description: 'True once the waiter has delivered this line to the guest' })
  @IsBoolean()
  served!: boolean;
}

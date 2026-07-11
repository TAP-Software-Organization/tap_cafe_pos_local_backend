import { ApiProperty } from '@nestjs/swagger';
import { IsNumber, Min } from 'class-validator';

export class OpenShiftDto {
  @ApiProperty({ minimum: 0 })
  @IsNumber()
  @Min(0)
  openingCash!: number;
}

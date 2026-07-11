import { ApiProperty } from '@nestjs/swagger';
import { IsString, MinLength } from 'class-validator';

export class CancelOrderDto {
  @ApiProperty()
  @IsString()
  @MinLength(1)
  reason!: string;
}

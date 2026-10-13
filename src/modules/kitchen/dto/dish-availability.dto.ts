import { ApiProperty } from '@nestjs/swagger';
import { IsBoolean } from 'class-validator';

/// The kitchen saying whether it can still make this dish today.
export class DishAvailabilityDto {
  @ApiProperty({ description: 'False when the kitchen has run out' })
  @IsBoolean()
  available!: boolean;
}

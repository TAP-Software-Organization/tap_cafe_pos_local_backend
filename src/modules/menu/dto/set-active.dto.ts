import { ApiProperty } from '@nestjs/swagger';
import { IsBoolean } from 'class-validator';

export class SetActiveDto {
  @ApiProperty({ description: 'false hides the item from the ordering catalog' })
  @IsBoolean()
  isActive!: boolean;
}

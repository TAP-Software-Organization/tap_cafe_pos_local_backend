import { ApiProperty } from '@nestjs/swagger';
import { ArrayMinSize, IsArray, IsUUID } from 'class-validator';

export class ComboSlotSelectionDto {
  @ApiProperty()
  @IsUUID()
  comboSlotId!: string;

  @ApiProperty({ type: [String], description: 'One dishId per pick — length should match the slot\'s quantity' })
  @IsArray()
  @ArrayMinSize(1)
  @IsUUID('4', { each: true })
  dishIds!: string[];
}

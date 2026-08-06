import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { ArrayUnique, IsArray, IsOptional, IsUUID } from 'class-validator';

export class AssignWaiterDto {
  @ApiPropertyOptional({
    type: [String],
    description:
      'Replace-all — waiters assigned to this table. Empty array clears all. Prefer this over waiterId.',
  })
  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @IsUUID('all', { each: true })
  waiterIds?: string[];

  @ApiPropertyOptional({ description: 'Single waiter — same as waiterIds: [waiterId]' })
  @IsOptional()
  @IsUUID()
  waiterId?: string;
}

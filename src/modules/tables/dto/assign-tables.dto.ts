import { ApiProperty } from '@nestjs/swagger';
import { ArrayUnique, IsArray, IsUUID } from 'class-validator';

export class AssignTablesDto {
  @ApiProperty({
    type: [String],
    description:
      'Replace-all — tables assigned to this waiter. Empty array clears all table assignments for the waiter.',
  })
  @IsArray()
  @ArrayUnique()
  @IsUUID('all', { each: true })
  tableIds!: string[];
}

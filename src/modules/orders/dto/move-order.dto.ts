import { ApiProperty } from '@nestjs/swagger';
import { IsUUID } from 'class-validator';

/// Where the guests have moved to.
export class MoveOrderDto {
  @ApiProperty({ description: 'The table the order is moving to. Must be free.' })
  @IsUUID()
  tableId!: string;
}

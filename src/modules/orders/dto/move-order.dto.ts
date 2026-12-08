import { ApiProperty } from '@nestjs/swagger';
import { IsBoolean, IsOptional, IsUUID } from 'class-validator';

/// Where the guests have moved to.
export class MoveOrderDto {
  @ApiProperty({
    description:
      'The table the order is moving to. A busy table takes it as a separate bill ' +
      '(split_from_order_id → the bill already there).',
  })
  @IsUUID()
  tableId!: string;

  /// Move them there even though a booking is holding that table.
  @ApiProperty({ required: false, description: 'Move despite a booking holding the table' })
  @IsOptional()
  @IsBoolean()
  overrideBookingHold?: boolean;
}

import { ApiProperty } from '@nestjs/swagger';
import { IsIn } from 'class-validator';

export const TABLE_STATUSES = ['FREE', 'OCCUPIED', 'RESERVED'] as const;
export type TableStatusValue = (typeof TABLE_STATUSES)[number];

export class SetTableStatusDto {
  @ApiProperty({ enum: TABLE_STATUSES })
  @IsIn(TABLE_STATUSES)
  status!: TableStatusValue;
}

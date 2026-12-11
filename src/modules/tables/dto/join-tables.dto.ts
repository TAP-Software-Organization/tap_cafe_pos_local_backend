import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsOptional, IsUUID } from 'class-validator';

/// Which tables are being pushed together with this one.
export class JoinTablesDto {
  @ApiProperty({
    type: [String],
    description: 'Tables to join to this one, in the same hall. A live bill at one of them moves to this table as a separate bill.',
  })
  @IsArray()
  @ArrayMinSize(1)
  // A banquet is a room's worth of tables, not a hall's. The cap is here to
  // keep a typo from swallowing the floor, not because sixteen is a rule.
  @ArrayMaxSize(16)
  @IsUUID('4', { each: true })
  tableIds!: string[];
}

/// Which tables are being pulled back apart. Naming none takes the whole
/// party apart, which is what "разъединить" on the card means.
export class SplitTablesDto {
  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(16)
  @IsUUID('4', { each: true })
  tableIds?: string[];
}

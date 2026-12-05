import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsInt,
  IsOptional,
  IsUUID,
  Min,
  ValidateNested,
} from 'class-validator';

export class BillLineDto {
  @ApiPropertyOptional({ description: 'Order item to put on this bill' })
  @IsUUID()
  itemId!: string;

  @ApiPropertyOptional({
    description:
      'How many of that line go on this bill. At most what the line holds — ' +
      'a table of three sharing a pot of tea puts one of the three coffees here.',
    minimum: 1,
  })
  @IsInt()
  @Min(1)
  quantity!: number;
}

export class RequestBillDto {
  /// Which dishes go on this bill.
  ///
  /// Omitted means the whole order, which is what most bills are. A table
  /// splitting the bill sends the lines one party is paying for, and the rest
  /// stays on the order for the next paper.
  @ApiPropertyOptional({ type: [BillLineDto], maxItems: 200 })
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => BillLineDto)
  lines?: BillLineDto[];

  /// The till's own receipt printer, from the branch's list. Omitted — an
  /// older till, or one not set up — prints on the branch's default printer.
  @ApiPropertyOptional({ description: "Receipt printer to print on (the till's own)" })
  @IsOptional()
  @IsUUID()
  printerId?: string;
}

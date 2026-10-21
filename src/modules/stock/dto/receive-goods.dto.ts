import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMinSize,
  IsArray,
  IsISO8601,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

/// One line of a supplier's invoice, as the cashier types it.
export class ReceiveLineDto {
  @ApiProperty() @IsUUID() productId!: string;

  @ApiProperty({ description: 'In the unit the cafe buys in: 2 cases' })
  @IsNumber()
  @Min(0.000001)
  quantity!: number;

  @ApiPropertyOptional({
    description:
      'Which purchase unit that is. Left out means the product’s own base unit, one to one.',
  })
  @IsOptional()
  @IsUUID()
  unitId?: string;

  @ApiProperty({ description: 'Price of one of those units, not of a gram' })
  @IsNumber()
  @Min(0)
  unitPrice!: number;
}

/// Goods arriving from a supplier.
export class ReceiveGoodsDto {
  @ApiPropertyOptional() @IsOptional() @IsUUID() supplierId?: string;

  @ApiPropertyOptional({ description: 'Where it goes; the branch default when absent' })
  @IsOptional()
  @IsUUID()
  storagePlaceId?: string;

  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(60) number?: string;

  @ApiPropertyOptional({
    description: 'When the goods arrived, which is not when somebody typed them in',
  })
  @IsOptional()
  @IsISO8601()
  receivedAt?: string;

  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(400) note?: string;

  @ApiProperty({ type: [ReceiveLineDto] })
  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => ReceiveLineDto)
  lines!: ReceiveLineDto[];
}

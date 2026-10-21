import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsInt, IsNumber, IsOptional, IsPositive, IsString, IsUUID, MaxLength, Min } from 'class-validator';

/// What the cook made.
export class CreateProductionDto {
  @ApiProperty({ description: 'The semi-finished good that was made' })
  @IsUUID()
  productId!: string;

  @ApiPropertyOptional({ description: 'Where it was made and where it now sits; the branch default when absent' })
  @IsOptional()
  @IsUUID()
  storagePlaceId?: string;

  @ApiPropertyOptional({ default: 1, description: 'How many runs of the recipe' })
  @IsOptional()
  @IsInt()
  @IsPositive()
  batches?: number;

  @ApiProperty({
    description:
      'What actually came out, in the product base unit. The screen offers the planned yield ' +
      'times the batches; a cook who weighed the pot corrects it.',
  })
  @IsNumber()
  @Min(0)
  outputQty!: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(400)
  note?: string;
}

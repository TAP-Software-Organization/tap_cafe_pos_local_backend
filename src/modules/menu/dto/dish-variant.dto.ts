import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsInt, IsNumber, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';

/// A dish's portion — Small / Medium / Large, or whatever the cafe calls it.
///
/// The price is a delta on the dish's own price, not a price of its own: the
/// smallest portion is the dish's price with a delta of zero, and the bigger
/// ones add to it. That is how the server and the website already read this
/// table, and it means raising a dish's price raises every portion with it.
///
/// Named the way a dish is, in three languages: "S" and "30 cm" read the same
/// everywhere, "Большая порция" does not, and the guest tablet, the kitchen
/// screen and the receipt each print in their own.
export class DishVariantDto {
  @ApiProperty({
    maxLength: 120,
    description: 'What the guest sees — "Small", "30 cm". The base every client falls back to.',
  })
  @IsString()
  @MaxLength(120)
  nameEn!: string;

  @ApiPropertyOptional({ maxLength: 120 })
  @IsOptional()
  @IsString()
  @MaxLength(120)
  nameRu?: string;

  @ApiPropertyOptional({ maxLength: 120 })
  @IsOptional()
  @IsString()
  @MaxLength(120)
  nameTm?: string;

  @ApiPropertyOptional({
    default: 0,
    description: 'Added to the dish price for this portion. 0 for the base one.',
  })
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(99_999_999)
  priceDelta?: number;

  @ApiPropertyOptional({
    description: 'Order on the screen. Omitted, portions keep the order they were sent in.',
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  sortOrder?: number;
}

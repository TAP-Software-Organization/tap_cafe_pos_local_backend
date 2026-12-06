import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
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

export class SplitLineDto {
  @ApiProperty({ description: 'Order item to take out of this order' })
  @IsUUID()
  itemId!: string;

  @ApiProperty({
    description:
      'How many of that line go to the new order. At most what the line holds; ' +
      'less splits the line in two.',
    minimum: 1,
  })
  @IsInt()
  @Min(1)
  quantity!: number;
}

/// Вынести часть заказа в новый заказ.
///
/// Кассир забыл закрыть заказ ушедших гостей, и новые гости дозаказали
/// поверх него. Строки, которые выбрали, уходят в отдельный заказ: его можно
/// оплатить и закрыть, не трогая остальное.
export class SplitOrderDto {
  @ApiProperty({ type: [SplitLineDto], maxItems: 200 })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => SplitLineDto)
  lines!: SplitLineDto[];

  /// Свободный стол для нового заказа. Без него заказ за столом выносится
  /// без стола: на одном столе одновременно живёт только один заказ.
  @ApiPropertyOptional({ description: 'A free table for the new order (dine-in only)' })
  @IsOptional()
  @IsUUID()
  tableId?: string;
}

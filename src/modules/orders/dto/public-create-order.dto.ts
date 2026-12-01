import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import { AddItemDto, MAX_NOTE_LENGTH } from './add-item.dto';

export class PublicCreateOrderDto {
  @ApiProperty({ description: 'The table this tablet is fixed to' })
  @IsUUID()
  tableId!: string;

  /// Что гость выбрал в корзине: поесть здесь, забрать с собой или привезти.
  ///
  /// Планшет прибит к столу, но заказ с него — не обязательно в зале: гость
  /// у стойки берёт тот же планшет, чтобы собрать пакет. Переключатель в
  /// меню был всегда, а сюда не доезжал — заказ выходил «в зале» на столе,
  /// к которому планшет привязан, и занимал его.
  ///
  /// `tableId` остаётся обязательным и для «с собой»: по нему находится
  /// филиал. Но за стол такой заказ не садится.
  @ApiPropertyOptional({ enum: ['DINE_IN', 'TAKEAWAY', 'DELIVERY'], default: 'DINE_IN' })
  @IsOptional()
  @IsIn(['DINE_IN', 'TAKEAWAY', 'DELIVERY'])
  orderType?: 'DINE_IN' | 'TAKEAWAY' | 'DELIVERY';

  @ApiPropertyOptional({ maxLength: 300, description: 'DELIVERY only' })
  @IsOptional()
  @IsString()
  @MaxLength(300)
  deliveryAddress?: string;

  @ApiProperty({ type: [AddItemDto], description: 'Everything the customer picked, in one submission', maxItems: 100 })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => AddItemDto)
  items!: AddItemDto[];

  @ApiPropertyOptional({ maxLength: 50 })
  @IsOptional()
  @IsString()
  @MaxLength(50)
  customerName?: string;

  @ApiPropertyOptional({ maxLength: 20 })
  @IsOptional()
  @IsString()
  @MaxLength(20)
  customerPhone?: string;

  @ApiPropertyOptional({ maxLength: MAX_NOTE_LENGTH })
  @IsOptional()
  @IsString()
  @MaxLength(MAX_NOTE_LENGTH)
  note?: string;
}

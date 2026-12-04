import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  IsArray,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
} from 'class-validator';

/// Какую услугу из справочника филиала поставить на заказ.
export class AddOrderServiceChargeDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  serviceChargeId!: string;
}

/// Весь набор услуг заказа: что прислали — то и стоит.
///
/// Кассир переставляет птички в списке, а не добавляет и снимает по одной.
/// Пустой список — «никаких услуг», и это законный ответ: именно так
/// снимают всё.
export class SetServiceChargesDto {
  @ApiProperty({ type: [String], description: 'Услуги, которые должны остаться' })
  @IsArray()
  @ArrayMaxSize(50)
  @IsUUID('4', { each: true })
  serviceChargeIds!: string[];

  /// Почему сняли. Необязательно, но кассира об этом спрашивают.
  @ApiPropertyOptional({ maxLength: 400 })
  @IsOptional()
  @IsString()
  @MaxLength(400)
  note?: string;
}

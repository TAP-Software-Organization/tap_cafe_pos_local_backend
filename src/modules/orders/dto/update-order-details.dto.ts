import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsInt, IsISO8601, IsNumber, IsOptional, IsString, Max, MaxLength, Min, ValidateIf } from 'class-validator';
import { MAX_NOTE_LENGTH } from './add-item.dto';

/**
 * Поправить то, что гость продиктовал: телефон, адрес, цену поездки, заметку.
 *
 * Заказ по телефону записывают под разговор, и половина сказанного меняется
 * ещё в этом же разговоре: «нет, везите на работу», «перезвоните на другой
 * номер», «добавьте, пожалуйста, без лука». До сих пор у кассы не было ни
 * одной двери к этим полям — заказ приходилось отменять и заводить заново.
 *
 * Поле, которого нет в запросе, не трогают. Пустая строка — это «сотри»:
 * так снимают заметку и телефон. Адрес у доставки стереть нельзя — везти
 * будет некуда.
 */
export class UpdateOrderDetailsDto {
  /// Приготовить к 18:30 (ISO, со сдвигом). Перенос времени до печати
  /// учитывается; после того как кухня получила заказ — уже нет. Нет поля или null — «как можно скорее».
  @ApiPropertyOptional({ description: 'Ко времени (ISO 8601); null — как можно скорее', nullable: true })
  @IsOptional()
  @ValidateIf((o) => o.scheduledFor !== null)
  @IsISO8601({ strict: true })
  scheduledFor?: string | null;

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

  @ApiPropertyOptional({ description: 'Куда везти. У доставки не может быть пустым', maxLength: 250 })
  @IsOptional()
  @IsString()
  @MaxLength(250)
  deliveryAddress?: string;

  /// Цена поездки, поставленная руками. `null` — вернуть цену филиала:
  /// кассир назвал свою цифру, а потом передумал, и заказ должен снова
  /// считаться по прайсу, а не остаться с ценой, которую уже никто не
  /// помнит.
  @ApiPropertyOptional({
    description: 'Своя цена поездки; null — считать по прайсу филиала',
    nullable: true,
  })
  @IsOptional()
  @ValidateIf((o) => o.deliveryFee !== null)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(10000)
  deliveryFee?: number | null;

  /// Кому идёт плата за доставку этого заказа (12 дек 2026): true — ресторану
  /// (курьер сдаёт всё, доставка — выручка), false — курьерам. Только у
  /// доставки.
  @ApiPropertyOptional({ description: 'Delivery fee to the cafe (true) or the couriers (false); deliveries only' })
  @IsOptional()
  @IsBoolean()
  deliveryFeeToCafe?: boolean;

  @ApiPropertyOptional({ description: 'District of the courier service; null — the cafe delivers itself, at its own price', nullable: true })
  @IsOptional()
  @ValidateIf((o) => o.deliveryRegionId !== null)
  @IsInt()
  deliveryRegionId?: number | null;

  @ApiPropertyOptional({ maxLength: MAX_NOTE_LENGTH })
  @IsOptional()
  @IsString()
  @MaxLength(MAX_NOTE_LENGTH)
  note?: string;
}

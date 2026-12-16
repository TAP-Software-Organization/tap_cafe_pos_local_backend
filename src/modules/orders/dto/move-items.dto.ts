import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { ArrayNotEmpty, IsArray, IsOptional, IsUUID } from 'class-validator';

/// Куда перенести то, что гость заказал с планшета, а официант ещё не принял
/// (Расул, 17 дек 2026: «официант мог выбирать, в какой именно заказ
/// добавить блюдо»).
export class MoveItemsDto {
  /// Счёт того же стола, на который блюда должны лечь.
  ///
  /// Стол с несколькими счетами — обычное дело: компания попросила считать
  /// врозь, и касса открыла второй счёт рядом с основным. Планшет же кладёт
  /// заказ на основной, потому что гость, который ткнул в меню, про счета
  /// ничего не говорил. Решает официант, и решает у стола.
  @ApiProperty({ format: 'uuid' })
  @IsUUID('4')
  targetOrderId!: string;

  /// Какие строки перенести. Пусто — все непринятые.
  ///
  /// Обе формы нужны: гость за одним концом стола заказал три блюда «на нас
  /// двоих», и половина идёт в другой счёт.
  @ApiPropertyOptional({ type: [String], format: 'uuid' })
  @IsOptional()
  @IsArray()
  @ArrayNotEmpty()
  @IsUUID('4', { each: true })
  itemIds?: string[];
}

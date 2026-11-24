import { ApiPropertyOptional } from '@nestjs/swagger';
import { ArrayNotEmpty, IsArray, IsOptional, IsUUID } from 'class-validator';

export class RejectItemsDto {
  /// Какие именно строки снять. Пусто — все непринятые.
  ///
  /// Обе формы нужны за одним столом. Официант подошёл, гость сказал «всё
  /// отменяйте» — это панель целиком, без перечисления. Гость сказал «а вот
  /// второе уберите» — это одна строка, и остальное должно уйти на кухню как
  /// ни в чём не бывало.
  ///
  /// Строка, которой в списке ожидающих нет, — это отказ, а не тихий пропуск:
  /// клиент, который прислал чужой или уже снятый id, считает, что снял его,
  /// и официант уйдёт от стола с неверной картиной.
  @ApiPropertyOptional({ type: [String], format: 'uuid' })
  @IsOptional()
  @IsArray()
  @ArrayNotEmpty()
  @IsUUID('4', { each: true })
  itemIds?: string[];
}

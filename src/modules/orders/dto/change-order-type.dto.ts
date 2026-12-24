import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsInt, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';

/**
 * Куда переводят заказ: гость передумал забирать сам, или наоборот —
 * приехал за тем, что просил привезти; или это еда для своих («Персонал»).
 *
 * Только в заказ без стола. Заказ из зала сюда тоже можно перевести (8 дек
 * 2026) — стол при этом освобождается; обратно за стол — `PATCH
 * /orders/:id/table`.
 */
export class ChangeOrderTypeDto {
  @ApiProperty({ enum: ['TAKEAWAY', 'DELIVERY', 'STAFF'] })
  @IsIn(['TAKEAWAY', 'DELIVERY', 'STAFF'])
  orderType!: 'TAKEAWAY' | 'DELIVERY' | 'STAFF';

  @ApiPropertyOptional({
    description:
      'Куда везти. Обязателен при переводе в доставку, если адреса у заказа ещё нет.',
    maxLength: 250,
  })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(250)
  deliveryAddress?: string;

  @ApiPropertyOptional({ description: 'District of the courier service, for DELIVERY only' })
  @IsOptional()
  @IsInt()
  deliveryRegionId?: number;
}

import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';

/**
 * Куда переводят заказ: гость передумал забирать сам, или наоборот —
 * приехал за тем, что просил привезти.
 *
 * Только между «с собой» и доставкой. Заказ в зале держит стол, и перевод
 * его куда-либо — это ещё и освобождение стола: другая операция, с другими
 * вопросами, и делать её заодно значило бы отпустить стол молча.
 */
export class ChangeOrderTypeDto {
  @ApiProperty({ enum: ['TAKEAWAY', 'DELIVERY'] })
  @IsIn(['TAKEAWAY', 'DELIVERY'])
  orderType!: 'TAKEAWAY' | 'DELIVERY';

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
}

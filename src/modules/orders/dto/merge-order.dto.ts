import { ApiProperty } from '@nestjs/swagger';
import { IsUUID } from 'class-validator';

/// Куда влить заказ: другой открытый заказ того же вида без стола.
export class MergeOrderDto {
  @ApiProperty({
    description:
      'The open order of the same kind (TAKEAWAY, DELIVERY or STAFF) that takes this ' +
      "order's dishes. It keeps its number, address, courier and delivery price; this " +
      'one is cancelled empty, with the reason naming the order it went into.',
  })
  @IsUUID()
  targetOrderId!: string;
}

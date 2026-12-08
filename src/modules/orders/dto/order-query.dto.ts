import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsISO8601,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

const ORDER_STATUSES = [
  // PENDING was missing, so the one status worth filtering on server-side —
  // guest orders waiting for a waiter — was the one the API rejected.
  'PENDING',
  'OPEN',
  'SENT_TO_KITCHEN',
  'COOKING',
  'READY',
  'OUT_FOR_DELIVERY',
  'DELIVERED',
  'CLOSED',
  'CANCELLED',
] as const;

export const ORDER_TYPES = ['DINE_IN', 'TAKEAWAY', 'DELIVERY', 'STAFF'] as const;

export const DEFAULT_ORDER_PAGE_SIZE = 25;
export const MAX_ORDER_PAGE_SIZE = 100;

export class OrderQueryDto {
  @ApiPropertyOptional({ enum: ORDER_STATUSES })
  @IsOptional()
  @IsIn(ORDER_STATUSES)
  status?: (typeof ORDER_STATUSES)[number];

  /// Everything that is not finished with, whatever status it is sitting in.
  ///
  /// "Still going" is the question a cashier scanning the day actually asks,
  /// and it is not one status: an order can be OPEN, SENT_TO_KITCHEN,
  /// COOKING, READY or OUT_FOR_DELIVERY and be equally live. Filtering by
  /// `status=OPEN` to mean that hides every order the kitchen has picked up,
  /// which is most of them at service.
  ///
  /// Ignored when `status` names one — asking for both is asking two
  /// questions, and the specific one is the one that was typed.
  @ApiPropertyOptional({
    description: 'Only orders that are neither CLOSED nor CANCELLED',
  })
  @IsOptional()
  @Transform(({ value }) => value === true || value === 'true')
  @IsBoolean()
  live?: boolean;

  /// Free text across the things staff actually recognise an order by: its
  /// number, the table it sits on, a dish on it, or the customer's name.
  /// Searching on the server matters now that the list is paged — filtering
  /// the current page only would silently hide matches on every other one.
  @ApiPropertyOptional({ description: 'Order number, table name, dish name, customer or note' })
  @IsOptional()
  @IsString()
  @MaxLength(80)
  search?: string;

  @ApiPropertyOptional({
    description: 'Only orders on this table. The console lists a table\'s bills, ' +
      'and matching on the table name instead would make "Table 1" catch "Table 11".',
  })
  @IsOptional()
  @IsUUID()
  tableId?: string;

  @ApiPropertyOptional({
    enum: ORDER_TYPES,
    description:
      'Only orders of this type. A delivery or a takeaway sits on no table, ' +
      'so filtering by tableId is not a way to reach one.',
  })
  @IsOptional()
  @IsIn(ORDER_TYPES)
  orderType?: (typeof ORDER_TYPES)[number];

  @ApiPropertyOptional({ description: 'Orders created at or after this instant' })
  @IsOptional()
  @IsISO8601()
  dateFrom?: string;

  @ApiPropertyOptional({ description: 'Orders created at or before this instant' })
  @IsOptional()
  @IsISO8601()
  dateTo?: string;

  /// Доделанные — только сегодняшние.
  ///
  /// Экран стола и списки «Доставка» и «С собой» показывают сегодняшний
  /// день, а не всю историю кафе: вчерашние закрытые счета там никому не
  /// нужны. Но счёт, открытый вчера и до сих пор живой, с экрана пропасть
  /// не должен — за столом сидят, и закрывать его будут отсюда. Поэтому
  /// граница кладётся на доделанные, а не на все подряд; `dateFrom`,
  /// которым пользуется экран «Все заказы», по-прежнему режет всё.
  ///
  /// Флаг, а не время: начало дня считает коробка, по часовому поясу
  /// филиала. Планшет считал бы по своим часам, а они врут — ровно про это
  /// заведён `/box-clock-check`.
  ///
  /// 8 дек 2026 (Расул: «кассиры ошибаются»): без названного статуса и без
  /// дат это рабочий список, и доделанных в нём нет совсем — только живые.
  /// С `status=CLOSED`/`CANCELLED` по-прежнему приходят сегодняшние такие.
  @ApiPropertyOptional({
    description:
      'The working list of a table or a table-less kind. With no status and no ' +
      'dates: live orders only, however old. With a named status: closed or ' +
      "cancelled ones from the start of today in the branch's timezone.",
  })
  @IsOptional()
  @Transform(({ value }) => value === true || value === 'true')
  @IsBoolean()
  settledToday?: boolean;

  @ApiPropertyOptional({ default: 1, minimum: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @ApiPropertyOptional({ default: DEFAULT_ORDER_PAGE_SIZE, maximum: MAX_ORDER_PAGE_SIZE })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(MAX_ORDER_PAGE_SIZE)
  limit?: number;
}

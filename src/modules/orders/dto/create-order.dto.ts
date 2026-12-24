import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsISO8601,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { AddItemDto, MAX_NOTE_LENGTH } from './add-item.dto';

export class CreateOrderDto {
  /// Приготовить к 18:30 (ISO, со сдвигом) — стол, с собой, доставка. Кухня получит
  /// его за 30 минут до этого. Нет поля или null — «как можно скорее».
  @ApiPropertyOptional({ description: 'Ко времени (ISO 8601); null — как можно скорее', nullable: true })
  @IsOptional()
  @ValidateIf((o) => o.scheduledFor !== null)
  @IsISO8601({ strict: true })
  scheduledFor?: string | null;

  /// An order exists because something was ordered. Creating one empty and
  /// filling it afterwards left OPEN orders holding nothing — visible on the
  /// floor plan as an occupied table with no reason. Same shape the tablet's
  /// public order has always used.
  @ApiProperty({ type: [AddItemDto], description: 'At least one item — an order is never empty', maxItems: 100 })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => AddItemDto)
  items!: AddItemDto[];

  /// Seat them even though a booking is holding this table.
  ///
  /// The waiter is in the room and can see whether these guests will be gone
  /// before the booked ones arrive. Saying so explicitly is what separates a
  /// judgement call from a mistake — and the till and the manager are told
  /// either way.
  @ApiProperty({ required: false, description: 'Seat despite a booking holding the table' })
  @IsOptional()
  @IsBoolean()
  overrideBookingHold?: boolean;

  /// Новые гости за столом, чей прошлый счёт ещё открыт: попросили счёт, но
  /// не заплатили, или его забыли закрыть. Заказ встаёт рядом отдельным
  /// счётом. Без поля блюда, как и раньше, ложатся в открытый счёт стола.
  @ApiProperty({ required: false, description: 'Open a separate bill at an occupied table' })
  @IsOptional()
  @IsBoolean()
  newBill?: boolean;

  /// STAFF — «Персонал»: сотрудникам и знакомым, без стола; платится как
  /// обычный заказ (8 дек 2026).
  @ApiProperty({ enum: ['DINE_IN', 'TAKEAWAY', 'DELIVERY', 'STAFF'] })
  @IsIn(['DINE_IN', 'TAKEAWAY', 'DELIVERY', 'STAFF'])
  orderType!: 'DINE_IN' | 'TAKEAWAY' | 'DELIVERY' | 'STAFF';

  @ApiPropertyOptional({ description: 'Required for DINE_IN' })
  @IsOptional()
  @IsUUID()
  tableId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(1000)
  guestsCount?: number;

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

  @ApiPropertyOptional({ description: 'Required for DELIVERY', maxLength: 255 })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  deliveryAddress?: string;

  /// Цена поездки, поставленная руками, вместо цены филиала.
  ///
  /// Её здесь уже не было: цифра приходила из запроса, касса вводила её в
  /// каждый заказ, и одна и та же поездка стоила столько, сколько вспомнил
  /// принявший звонок. Цену назначает филиал — и назначает по-прежнему,
  /// когда этого поля нет.
  ///
  /// Но кассир иногда знает про поездку то, чего не знает прайс: адрес за
  /// городом, второй подъём на этаж, свой человек. Поэтому поле вернулось
  /// правкой поверх: заполненное, оно остаётся на заказе (`deliveryFeeOverride`)
  /// и переживает пересчёт — иначе первое же изменение корзины стёрло бы
  /// его ценой филиала. Порог бесплатной доставки к такой цене не
  /// применяется: её поставили, зная заказ.
  @ApiPropertyOptional({ description: 'Set by hand for this order; the branch price otherwise' })
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(10000)
  deliveryFee?: number;

  /// Кому идёт плата за доставку этого заказа (12 дек 2026): true — ресторану
  /// (курьер сдаёт всё), false — курьерам (сдаёт без доставки). Нет поля —
  /// как настроен филиал (branches.delivery_fee_to_cafe). Только для доставки.
  @ApiPropertyOptional({ description: 'Delivery fee to the cafe (true) or the couriers (false); the branch setting when absent' })
  @IsOptional()
  @IsBoolean()
  deliveryFeeToCafe?: boolean;

  /// Район курьерской службы (GET /orders/delivery-regions). С ним цена поездки —
  /// тариф службы: deliveryFee и deliveryFeeToCafe не читаются, нужен телефон.
  @ApiPropertyOptional({ description: 'District of the courier service; sets the delivery price' })
  @IsOptional()
  @IsInt()
  deliveryRegionId?: number;


  @ApiPropertyOptional({ maxLength: MAX_NOTE_LENGTH })
  @IsOptional()
  @IsString()
  @MaxLength(MAX_NOTE_LENGTH)
  note?: string;
}

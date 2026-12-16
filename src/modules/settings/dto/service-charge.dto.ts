import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Max,
  Min,
  ValidateIf,
} from 'class-validator';

/// How a charge's price is read. A checked string rather than an enum, for
/// the reason the column is one: a later kind of price should not be a value
/// an older box fails on.
export const SERVICE_CHARGE_TYPES = ['FIXED', 'PERCENT'] as const;
export type ServiceChargeType = (typeof SERVICE_CHARGE_TYPES)[number];

/// Куда услуга двигает счёт. CHARGE прибавляет — VIP-комната, пробковый
/// сбор; DISCOUNT отнимает — «Персонал — минус 20%», «Босс — минус 100%».
/// Сумма в обоих случаях неотрицательная, знак живёт здесь.
export const SERVICE_CHARGE_DIRECTIONS = ['CHARGE', 'DISCOUNT'] as const;
export type ServiceChargeDirection = (typeof SERVICE_CHARGE_DIRECTIONS)[number];

/// A new thing the branch charges for besides the food.
export class CreateServiceChargeDto {
  @ApiProperty({ example: 'VIP room', maxLength: 120 })
  @IsString()
  @Length(1, 120)
  name!: string;

  @ApiPropertyOptional({ maxLength: 120 })
  @IsOptional()
  @IsString()
  @Length(1, 120)
  nameRu?: string;

  @ApiPropertyOptional({ maxLength: 120 })
  @IsOptional()
  @IsString()
  @Length(1, 120)
  nameTm?: string;

  @ApiPropertyOptional({ maxLength: 120 })
  @IsOptional()
  @IsString()
  @Length(1, 120)
  nameTr?: string;

  @ApiPropertyOptional({ enum: SERVICE_CHARGE_DIRECTIONS, default: 'CHARGE' })
  @IsOptional()
  @IsIn(SERVICE_CHARGE_DIRECTIONS)
  direction?: ServiceChargeDirection;

  @ApiProperty({ enum: SERVICE_CHARGE_TYPES })
  @IsIn(SERVICE_CHARGE_TYPES)
  chargeType!: ServiceChargeType;

  /// Manat for FIXED, per cent of the food for PERCENT. The hundred cap is
  /// checked against the type in the service, not here: a DTO cannot see one
  /// field from another's validator.
  @ApiProperty({ example: 200 })
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(1000000)
  amount!: number;

  /// The hall this is charged for. Set, and every order at a table in that
  /// hall carries it; left out, and it is only ever added by hand.
  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID()
  hallId?: string;

  /// Один стол вместо целого зала: «вот эта кабинка стоит денег».
  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID()
  tableId?: string;

  /// Заказ без стола, на который встаёт услуга (8 дек 2026). Пусто — за
  /// столом, и тогда действуют зал и стол.
  @ApiPropertyOptional({ enum: ['TAKEAWAY', 'DELIVERY', 'STAFF'] })
  @IsOptional()
  @IsIn(['TAKEAWAY', 'DELIVERY', 'STAFF'])
  orderType?: string;

  /// Ставится на заказ сама, без кассира. Так в справочник переехало
  /// обслуживание: с залом — на заказы этого зала, без зала — на все заказы
  /// за столом.
  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @IsBoolean()
  isAuto?: boolean;

  /// «По закупочной»: заказ с этой услугой стоит себестоимость техкарт.
  /// Ставит её на заказ только тот, у кого orders.cost_price; сама она не
  /// встаёт никогда, даже с isAuto.
  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @IsBoolean()
  atCost?: boolean;

  /// Сколько процентов услуги идёт персоналу (17 дек 2026). По этой доле
  /// считается заработок официанта: из пятнадцати процентов за обслуживание
  /// кафе отдаёт залу, скажем, половину. Ноль — услуга к деньгам персонала
  /// отношения не имеет: время столов, VIP-кабинка, плата за бронь.
  @ApiPropertyOptional({ default: 0, minimum: 0, maximum: 100 })
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100)
  staffSharePercent?: number;

  /// Услуга берётся за придержанный стол: встаёт на заказ, открытый у брони,
  /// один раз на бронь. Так плата за бронь переехала из отдельного числа на
  /// филиале в общий справочник.
  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @IsBoolean()
  onBooking?: boolean;

  @ApiPropertyOptional({ default: true })
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @ApiPropertyOptional({ default: 0 })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(10000)
  sortOrder?: number;
}

/// Everything about a charge can be changed, and only what is sent is.
/// `hallId: null` unhooks it from its hall and makes it a manual one again.
export class UpdateServiceChargeDto {
  @ApiPropertyOptional({ maxLength: 120 })
  @IsOptional()
  @IsString()
  @Length(1, 120)
  name?: string;

  @ApiPropertyOptional({ maxLength: 120 })
  @IsOptional()
  @IsString()
  @Length(1, 120)
  nameRu?: string;

  @ApiPropertyOptional({ maxLength: 120 })
  @IsOptional()
  @IsString()
  @Length(1, 120)
  nameTm?: string;

  @ApiPropertyOptional({ maxLength: 120 })
  @IsOptional()
  @IsString()
  @Length(1, 120)
  nameTr?: string;

  @ApiPropertyOptional({ enum: SERVICE_CHARGE_DIRECTIONS })
  @IsOptional()
  @IsIn(SERVICE_CHARGE_DIRECTIONS)
  direction?: ServiceChargeDirection;

  @ApiPropertyOptional({ enum: SERVICE_CHARGE_TYPES })
  @IsOptional()
  @IsIn(SERVICE_CHARGE_TYPES)
  chargeType?: ServiceChargeType;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(1000000)
  amount?: number;

  @ApiPropertyOptional({ format: 'uuid', nullable: true })
  @IsOptional()
  @IsUUID()
  hallId?: string | null;

  /// Один стол вместо целого зала. `null` отвязывает.
  @ApiPropertyOptional({ format: 'uuid', nullable: true })
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsUUID()
  tableId?: string | null;

  /// Заказ без стола, на который встаёт услуга. `null` — снова за столом.
  @ApiPropertyOptional({ enum: ['TAKEAWAY', 'DELIVERY', 'STAFF'], nullable: true })
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsIn(['TAKEAWAY', 'DELIVERY', 'STAFF'])
  orderType?: string | null;

  /// Ставится на заказ сама, без кассира. Так в справочник переехало
  /// обслуживание: с залом — на заказы этого зала, без зала — на все заказы
  /// за столом.
  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @IsBoolean()
  isAuto?: boolean;

  /// «По закупочной»: заказ с этой услугой стоит себестоимость техкарт.
  /// Ставит её на заказ только тот, у кого orders.cost_price; сама она не
  /// встаёт никогда, даже с isAuto.
  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @IsBoolean()
  atCost?: boolean;

  /// Доля персонала, проценты. Ноль — услуга не про деньги зала.
  @ApiPropertyOptional({ minimum: 0, maximum: 100 })
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100)
  staffSharePercent?: number;

  /// Берётся за придержанный стол, один раз на бронь.
  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  onBooking?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(10000)
  sortOrder?: number;
}

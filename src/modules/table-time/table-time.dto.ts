import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { SplitLineDto } from '../orders/dto/split-order.dto';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';

export class CreateTariffDto {
  @ApiProperty({ example: 'Вечер' })
  @IsString()
  @MaxLength(120)
  name!: string;

  @ApiPropertyOptional({ description: 'Зал, на который действует правило' })
  @IsOptional()
  @IsUUID()
  hallId?: string | null;

  @ApiPropertyOptional({ description: 'Один стол вместо зала' })
  @IsOptional()
  @IsUUID()
  tableId?: string | null;

  @ApiPropertyOptional({
    description: 'Дни недели битами ISO: 1 пн, 2 вт, 4 ср, 8 чт, 16 пт, 32 сб, 64 вс',
    default: 127,
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(127)
  daysMask?: number;

  @ApiPropertyOptional({ description: 'Минуты от полуночи, начало окна', default: 0 })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(1440)
  fromMinute?: number;

  @ApiPropertyOptional({
    description: 'Минуты от полуночи, конец окна. Меньше или равно началу — окно через полночь',
    default: 1440,
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(1440)
  toMinute?: number;

  @ApiProperty({ description: 'Цена часа' })
  @IsNumber()
  @Min(0)
  pricePerHour!: number;

  @ApiPropertyOptional({ description: 'Минимальное время к оплате, минуты', default: 0 })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(1440)
  minMinutes?: number;

  @ApiPropertyOptional({ description: 'Шаг округления времени, минуты', default: 1 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(60)
  roundingMinutes?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  sortOrder?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

export class UpdateTariffDto extends CreateTariffDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(120)
  declare name: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(0)
  declare pricePerHour: number;
}

export class StartSessionDto {
  @ApiProperty()
  @IsUUID()
  tableId!: string;

  @ApiPropertyOptional({ description: 'Оплаченное вперёд время, минуты' })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(24 * 60)
  prepaidMinutes?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100)
  guestsCount?: number;

  /// Игру запустили не в ту минуту, когда она началась: компания играет
  /// двадцать минут, а кассир только дошёл до кассы. Без этого поля время
  /// пришлось бы дарить или дописывать руками в счёт.
  ///
  /// Потолок в двенадцать часов — не правило заведения, а защита от опечатки:
  /// лишний ноль подарил бы столу сутки игры.
  @ApiPropertyOptional({ description: 'Игра идёт уже столько минут', maximum: 12 * 60 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(12 * 60)
  startedMinutesAgo?: number;

  @ApiPropertyOptional({ description: 'Бронь, по которой сел гость' })
  @IsOptional()
  @IsUUID()
  reservationId?: string;

  @ApiPropertyOptional({ description: 'Сажаем, хотя стол держит бронь' })
  @IsOptional()
  @IsBoolean()
  overrideBookingHold?: boolean;

  /// Гости едят за одним столом, а играют на другом: время идёт на их счёт,
  /// и своего счёта у бильярдного стола нет.
  @ApiPropertyOptional({ description: 'Открытый счёт, на который идёт игра' })
  @IsOptional()
  @IsUUID()
  orderId?: string;

  /// За прошлую игру ещё не заплатили, а новая компания уже у стола.
  @ApiPropertyOptional({ description: 'Открыть этому столу отдельный счёт' })
  @IsOptional()
  @IsBoolean()
  newBill?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(250)
  note?: string;
}

export class ExtendSessionDto {
  @ApiProperty({ description: 'Сколько минут оплатили сверх уже оплаченного' })
  @IsInt()
  @Min(1)
  @Max(24 * 60)
  minutes!: number;
}

export class MoveSessionDto {
  @ApiProperty({ description: 'Стол, за который садится гость' })
  @IsUUID()
  tableId!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(250)
  reason?: string;
}

export class PauseSessionDto {
  @ApiPropertyOptional({ description: 'Почему встало время' })
  @IsOptional()
  @IsString()
  @MaxLength(250)
  reason?: string;
}

export class SessionBillDto {
  @ApiProperty({ description: 'Счёт, на который перенести игру; null — отдельный счёт стола', nullable: true })
  @ValidateIf((o) => o.orderId !== null)
  @IsUUID()
  orderId!: string | null;
}

export class RoundDto {
  @ApiProperty({ type: [String], description: 'Кто платит за партию; несколько — поровну' })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(6)
  @IsString({ each: true })
  @MaxLength(30, { each: true })
  // Запятая и двоеточие разделяют имена в строке партии.
  @Matches(/^[^,:·]*\S[^,:·]*$/, { each: true, message: 'Имя игрока — без запятых и двоеточий' })
  payers!: string[];
}

export class SettleDto {
  @ApiPropertyOptional({ description: 'Сколько человек играет, вместе с уходящим' })
  @IsOptional()
  @IsInt()
  @Min(2)
  @Max(10)
  parts?: number;

  @ApiPropertyOptional({
    description:
      'Сколько человек уходит разом. Их доли считаются от одной отсечки времени, ' +
      'поэтому ушедшие вместе платят поровну. По умолчанию один.',
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(10)
  leaving?: number;

  @ApiPropertyOptional({
    description:
      'Сколько чеков напечатать уходящим: 1 — общий на всех, иначе по чеку на человека.',
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(10)
  bills?: number;

  @ApiPropertyOptional({ description: 'Игрок, который платит за свои партии' })
  @IsOptional()
  @IsString()
  @MaxLength(30)
  payer?: string;

  @ApiPropertyOptional({ description: 'Как назвать гостя в счёте' })
  @IsOptional()
  @IsString()
  @MaxLength(30)
  name?: string;

  @ApiPropertyOptional({ type: [SplitLineDto], description: 'Его блюда' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => SplitLineDto)
  lines?: SplitLineDto[];
}

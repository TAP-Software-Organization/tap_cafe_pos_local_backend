import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsBoolean,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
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

  @ApiPropertyOptional({ description: 'Бронь, по которой сел гость' })
  @IsOptional()
  @IsUUID()
  reservationId?: string;

  @ApiPropertyOptional({ description: 'Сажаем, хотя стол держит бронь' })
  @IsOptional()
  @IsBoolean()
  overrideBookingHold?: boolean;

  @ApiPropertyOptional({
    description: 'Продолжаем ту же компанию: игра садится в неоплаченный счёт прошлой',
  })
  @IsOptional()
  @IsBoolean()
  joinOpenBill?: boolean;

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

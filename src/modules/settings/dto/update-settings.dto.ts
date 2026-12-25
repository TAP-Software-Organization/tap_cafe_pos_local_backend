import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsArray,
  IsBoolean,
  IsIP,
  IsISO8601,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
  Validate,
  ValidateIf,
  ValidatorConstraint,
  type ValidatorConstraintInterface,
} from 'class-validator';
import { blankToNull } from '../../../common/utils/dto-transforms';
import {
  RECEIPT_DEFAULT_PLACEMENT,
  RECEIPT_ELEMENTS,
  type ElementStyle,
  type ReceiptElement,
} from '../../kitchen/escpos-printer';

const SIZES = ['NORMAL', 'TALL', 'BIG'];

/// The per-block styling map, checked key by key.
///
/// It reaches us as free-form JSON and goes to a `Json` column, so this is
/// the only place it is looked at. An unknown block name is refused rather
/// than stored and ignored: a console that sends `subtotal` when the bill
/// calls the block `summary` would otherwise save happily and change
/// nothing, and the manager would be left tapping a switch that does not
/// work.
@ValidatorConstraint({ name: 'receiptStyles' })
export class IsReceiptStyles implements ValidatorConstraintInterface {
  private detail = 'must be a map of blocks to { bold, size }';

  validate(value: unknown): boolean {
    if (value === null) return true;
    if (typeof value !== 'object' || Array.isArray(value)) {
      this.detail = 'must be an object';
      return false;
    }
    const known = new Set<string>(RECEIPT_ELEMENTS);
    for (const [element, style] of Object.entries(value as object)) {
      if (!known.has(element)) {
        this.detail = `has no block called "${element}"`;
        return false;
      }
      if (typeof style !== 'object' || style === null || Array.isArray(style)) {
        this.detail = `"${element}" must be an object`;
        return false;
      }
      for (const [key, setting] of Object.entries(style as object)) {
        if (key === 'bold') {
          if (typeof setting !== 'boolean') {
            this.detail = `"${element}.bold" must be true or false`;
            return false;
          }
        } else if (key === 'size') {
          if (typeof setting !== 'string' || !SIZES.includes(setting)) {
            this.detail = `"${element}.size" must be one of ${SIZES.join(', ')}`;
            return false;
          }
        } else {
          this.detail = `"${element}" has no setting called "${key}"`;
          return false;
        }
      }
    }
    return true;
  }

  defaultMessage(): string {
    return `receiptStyles ${this.detail}`;
  }
}

export type ReceiptStylesMap = Partial<Record<ReceiptElement, ElementStyle>>;

/// Which movable blocks print, checked the same way as the styling map.
///
/// Only the six that move are accepted. Sending `total: false` would be a
/// request to print a bill with no total on it, and is refused rather than
/// stored and quietly ignored.
@ValidatorConstraint({ name: 'receiptPlacement' })
export class IsReceiptPlacement implements ValidatorConstraintInterface {
  private detail = 'must be a map of blocks to true or false';

  validate(value: unknown): boolean {
    if (value === null) return true;
    if (typeof value !== 'object' || Array.isArray(value)) {
      this.detail = 'must be an object';
      return false;
    }
    for (const [element, shown] of Object.entries(value as object)) {
      if (!(element in RECEIPT_DEFAULT_PLACEMENT)) {
        this.detail = `"${element}" is not a block that moves`;
        return false;
      }
      if (typeof shown !== 'boolean') {
        this.detail = `"${element}" must be true or false`;
        return false;
      }
    }
    return true;
  }

  defaultMessage(): string {
    return `receiptPlacement ${this.detail}`;
  }
}

export type ReceiptPlacementMap = Partial<Record<ReceiptElement, boolean>>;

export class UpdateBranchSettingsDto {
  /// Added to every bill on top of what was ordered, after any discount:
  /// a 200-manat order at 10% is charged 220. Null or 0 turns it off.
  @ApiPropertyOptional({ description: 'Service charge, percent of the post-discount amount', minimum: 0, maximum: 100 })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(100)
  serviceTaxPercent?: number;

  @ApiPropertyOptional({ description: 'Cap on total promotion discount per order, percent', minimum: 0, maximum: 100 })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(100)
  maxOrderDiscountPercent?: number;

  /// Charged once per booking, on top of the food and outside the service
  /// charge. 0 turns it off.
  @ApiPropertyOptional({ description: 'What holding a table costs the guest', minimum: 0 })
  @IsOptional()
  @IsNumber()
  @Min(0)
  bookingFee?: number;

  /// One password for every menu tablet in the branch. Sent in the clear over
  /// the cafe's own network and stored only as a bcrypt hash; null clears it,
  /// and then the tablets say there is none rather than letting anyone past.
  @ApiPropertyOptional({
    description: 'Password the menu tablets ask for; null clears it',
    minLength: 4,
    maxLength: 64,
  })
  @Transform(blankToNull)
  @IsOptional()
  @IsString()
  @MinLength(4)
  @MaxLength(64)
  menuPassword?: string | null;

  @ApiPropertyOptional({ description: 'Where receipts print. Blank or null = no receipt printer.' })
  @Transform(blankToNull)
  @IsOptional()
  @IsIP(4)
  receiptPrinterIp?: string | null;

  @ApiPropertyOptional({ minimum: 1, maximum: 65535 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(65535)
  receiptPrinterPort?: number;

  @ApiPropertyOptional({ enum: ['en', 'ru', 'tm'], default: 'en' })
  @IsOptional()
  @IsIn(['en', 'ru', 'tm'])
  receiptPrinterLanguage?: string;

  @ApiPropertyOptional({
    enum: [80, 58],
    default: 80,
    description: 'Paper the receipt printer takes, in mm. 58 lays the bill out on 32 columns',
  })
  @IsOptional()
  @IsIn([80, 58])
  receiptPaperWidth?: number;

  @ApiPropertyOptional({
    enum: ['xprinter', 'zywell'],
    default: 'xprinter',
    description: 'Make of the printer. Zywell numbers its code pages differently from Xprinter',
  })
  @IsOptional()
  @IsIn(['xprinter', 'zywell'])
  receiptPrinterModel?: string;

  // --- How the bill is dressed ------------------------------------------
  //
  // Free text goes on a thermal roll 48 characters wide. The lengths below
  // are what fits in a couple of lines at normal size; the printer wraps
  // rather than truncates, so a longer slogan would simply eat the receipt.

  @ApiPropertyOptional({ maxLength: 80, description: 'One line under the cafe name' })
  @IsOptional()
  @IsString()
  @MaxLength(80)
  receiptSlogan?: string | null;

  @ApiPropertyOptional({ maxLength: 120 })
  @IsOptional()
  @IsString()
  @MaxLength(120)
  receiptAddress?: string | null;

  @ApiPropertyOptional({ maxLength: 40 })
  @IsOptional()
  @IsString()
  @MaxLength(40)
  receiptPhone?: string | null;

  @ApiPropertyOptional({ maxLength: 160, description: 'The last words before the cut' })
  @IsOptional()
  @IsString()
  @MaxLength(160)
  receiptFooter?: string | null;

  /// Per-block weight and size. Only the blocks being changed need to be
  /// sent; what is missing keeps the receipt's own default.
  @ApiPropertyOptional({
    description:
      'Per-block styling, e.g. { "total": { "bold": false }, "slogan": { "size": "TALL" } }',
    example: { total: { bold: false }, slogan: { size: 'TALL' } },
  })
  @IsOptional()
  @Validate(IsReceiptStyles)
  receiptStyles?: ReceiptStylesMap | null;

  /// Where the branch's own words print. Only the blocks being changed need
  /// to be sent; what is missing keeps the receipt's own default — all three
  /// under the cafe name, none above the sign-off.
  @ApiPropertyOptional({
    description:
      'Which movable blocks print, e.g. { "address": false, "addressBottom": true }',
    example: { address: false, addressBottom: true },
  })
  @IsOptional()
  @Validate(IsReceiptPlacement)
  receiptPlacement?: ReceiptPlacementMap | null;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  receiptShowLogo?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  receiptShowQr?: boolean;

  // --- Delivery (A-14 / A-16 / C-10) ---------------------------------------

  /// What delivery costs. Until now the cashier typed a figure into every
  /// delivery order and nothing checked it, so the same trip cost whatever
  /// whoever took the call remembered.
  @ApiPropertyOptional({ description: 'What delivery costs, before the free-from line' })
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(99999999)
  deliveryFee?: number;

  @ApiPropertyOptional({ description: 'Smallest order the branch will deliver' })
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(99999999)
  minOrder?: number;

  /// Null means there is no free-delivery line at all, which is not the same
  /// as a line of zero — that would make every delivery free.
  @ApiPropertyOptional({
    nullable: true,
    description: 'Order total from which delivery is free; null for never',
  })
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(99999999)
  freeDeliveryFrom?: number | null;

  @ApiPropertyOptional({ nullable: true, description: 'Fastest the kitchen promises, in minutes' })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(600)
  deliveryEtaMin?: number | null;

  @ApiPropertyOptional({ nullable: true, description: 'Slowest the kitchen promises, in minutes' })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(600)
  deliveryEtaMax?: number | null;

  /// «Не успеваем на N%» (#170): гость видит время блюд ×(1+N/100), вверх до
  /// 5 минут. 0 — выключено. Тот же предел, что у DTO сервера.
  @ApiPropertyOptional({ description: 'Extra time shown to guests, percent (0–300); null = 0' })
  // null — «выключить», то есть 0: колонка NOT NULL, и null дошёл бы до
  // базы и вернулся 500.
  @Transform(({ value }) => (value === null ? 0 : value))
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(300)
  delayPercent?: number;

  /// Checked in SQL as "null or above zero": a radius of nothing would refuse
  /// every address, including the one the cafe stands on.
  @ApiPropertyOptional({ nullable: true, description: 'How far the branch delivers, in km' })
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(9999)
  deliveryRadiusKm?: number | null;

  @ApiPropertyOptional({ nullable: true, description: 'What a courier earns per delivery' })
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(99999999)
  courierFee?: number | null;

  /// Кому идёт плата за доставку (12 дек 2026): false — курьерам (курьеры
  /// оставляют её себе, в кассу сдают заказ без доставки), true — ресторану
  /// (ресторан платит курьерам сам, курьер сдаёт в кассу всё). Необязательное:
  /// старая касса его не шлёт, и настройка остаётся как была.
  @ApiPropertyOptional({
    description:
      'Who keeps the delivery fee: false — the couriers (default), true — the restaurant, which pays its couriers itself',
  })
  @IsOptional()
  @IsBoolean()
  deliveryFeeToCafe?: boolean;

  // --- Which orders the branch takes ---------------------------------------

  @ApiPropertyOptional({ description: 'Takes orders at the table' })
  @IsOptional()
  @IsBoolean()
  dineInEnabled?: boolean;

  @ApiPropertyOptional({ description: 'Takes delivery orders' })
  @IsOptional()
  @IsBoolean()
  deliveryEnabled?: boolean;

  @ApiPropertyOptional({ description: 'Takes takeaway orders' })
  @IsOptional()
  @IsBoolean()
  takeawayEnabled?: boolean;

  /// A moment, not a switch: the kitchen is buried for the next hour and says
  /// so, and the pause lifts itself. Nobody has to remember to turn it back
  /// on — which is the thing a switch always fails at on a busy night.
  @ApiPropertyOptional({
    nullable: true,
    description: 'Stop taking orders until this moment (ISO 8601); null resumes now',
  })
  @IsOptional()
  @IsISO8601()
  ordersPausedUntil?: string | null;

  // --- Bookings (A-21) ------------------------------------------------------

  @ApiPropertyOptional({ description: 'Takes table bookings' })
  @IsOptional()
  @IsBoolean()
  acceptsReservations?: boolean;

  @ApiPropertyOptional({ description: 'Lets a booking come with its food chosen' })
  @IsOptional()
  @IsBoolean()
  allowsPreorder?: boolean;

  /// The same three the server allows, and the same three its SQL enforces.
  @ApiPropertyOptional({ enum: [15, 30, 60], description: 'Minutes between booking slots' })
  @IsOptional()
  @IsIn([15, 30, 60])
  bookingSlotMinutes?: number;

  @ApiPropertyOptional({ minimum: 1, maximum: 365, description: 'How far ahead a guest may book' })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(365)
  bookingHorizonDays?: number;

  @ApiPropertyOptional({ minimum: 0, maximum: 120, description: 'How long a booked table is held' })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(120)
  tableHoldMinutes?: number;

  @ApiPropertyOptional({
    minimum: 0,
    maximum: 240,
    description: 'No booking starts this close to closing time',
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(240)
  lastSeatingMinutes?: number;

  /// Сколько минут после отправки на кухню касса ещё отменяет заказ сама.
  /// Дальше — только администратор филиала. 0: после кухни только он.
  @ApiPropertyOptional({
    minimum: 0,
    maximum: 1440,
    default: 5,
    description:
      'Minutes after the kitchen got an order during which a cashier may still cancel it',
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(1440)
  kitchenCancelMinutes?: number;

  /// Может ли официант сам снять со счёта блюдо, которое уже принял.
  /// false — только касса и администратор филиала.
  @ApiPropertyOptional({
    default: true,
    description: 'Whether a waiter may take a dish off an order after accepting it',
  })
  @ValidateIf((_, v) => v !== undefined)
  @IsBoolean()
  waiterCanCancelAccepted?: boolean;

  /// Holidays and short days. Sanitised rather than validated field by field:
  /// the shared evaluator drops what it cannot read, and the same function
  /// decides here and on the server what a usable row looks like.
  @ApiPropertyOptional({
    description: 'Dates that break the weekly pattern',
    example: [{ date: '2026-01-01', closed: true, note: 'New Year' }],
  })
  @IsOptional()
  @IsArray()
  specialDays?: unknown[];
}

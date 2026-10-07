import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsIP,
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
}

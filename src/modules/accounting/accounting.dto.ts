import { Transform } from 'class-transformer';
import {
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
} from 'class-validator';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);
/** `""` from a form is «no value», not a value. */
const blankToNull = ({ value }: { value: unknown }) => (typeof value === 'string' && value.trim() === '' ? null : trim({ value }));

export class CategoryDto {
  @IsOptional() @Transform(blankToNull) @ValidateIf((_, v) => v !== null) @IsString() @MaxLength(80) nameRu?: string | null;
  @IsOptional() @Transform(blankToNull) @ValidateIf((_, v) => v !== null) @IsString() @MaxLength(80) nameTm?: string | null;
  @IsOptional() @Transform(blankToNull) @ValidateIf((_, v) => v !== null) @IsString() @MaxLength(80) nameEn?: string | null;
  /** Belongs to its month as a whole (rent, utilities). */
  @IsOptional() @IsBoolean() accrual?: boolean;
  @IsOptional() @IsInt() @Min(0) @Max(10_000) sortOrder?: number;
}

export class UpdateCategoryDto extends CategoryDto {
  /** true — to the archive, false — back from it. */
  @IsOptional() @IsBoolean() archived?: boolean;
}

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

export class ExpenseDto {
  /**
   * The client's own id for the new row: a retried POST (the network dropped
   * the answer) finds the row it already made instead of making a second.
   */
  @IsOptional() @IsUUID() id?: string;
  /** Omitted — the branch in view; null — the whole company (owner only). */
  @IsOptional() @ValidateIf((_, v) => v !== null) @IsUUID() branchId?: string | null;
  @IsUUID() categoryId!: string;
  @IsNumber({ maxDecimalPlaces: 2 }) @Min(0.01) @Max(1_000_000_000) amount!: number;
  /** The day the money left, YYYY-MM-DD. */
  @Matches(DAY) paidOn!: string;
  /** The month it belongs to, YYYY-MM. Omitted — the month it was paid in. */
  @IsOptional() @Matches(MONTH) periodMonth?: string;
  @IsOptional() @Transform(blankToNull) @ValidateIf((_, v) => v !== null) @IsString() @MaxLength(500) comment?: string | null;
  /** Из какой кассы оплачен (11 Dec 2026); null — не сказано. */
  @IsOptional() @ValidateIf((_, v) => v !== null) @IsUUID() cashDeskId?: string | null;
}

export class UpdateExpenseDto {
  @IsOptional() @ValidateIf((_, v) => v !== null) @IsUUID() branchId?: string | null;
  @IsOptional() @IsUUID() categoryId?: string;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0.01) @Max(1_000_000_000) amount?: number;
  @IsOptional() @Matches(DAY) paidOn?: string;
  @IsOptional() @Matches(MONTH) periodMonth?: string;
  @IsOptional() @Transform(blankToNull) @ValidateIf((_, v) => v !== null) @IsString() @MaxLength(500) comment?: string | null;
  /** Из какой кассы оплачен (11 Dec 2026); null — не сказано. */
  @IsOptional() @ValidateIf((_, v) => v !== null) @IsUUID() cashDeskId?: string | null;
}

export class TemplateDto {
  @IsOptional() @IsUUID() id?: string;
  @IsOptional() @ValidateIf((_, v) => v !== null) @IsUUID() branchId?: string | null;
  @IsUUID() categoryId!: string;
  @IsNumber({ maxDecimalPlaces: 2 }) @Min(0.01) @Max(1_000_000_000) amount!: number;
  /** The day of the month it is paid; 31 means the last day of a shorter month. */
  @IsInt() @Min(1) @Max(31) dayOfMonth!: number;
  /** YYYY-MM, the first month. */
  @Matches(MONTH) startMonth!: string;
  /** YYYY-MM, the last month; null — until stopped. */
  @IsOptional() @ValidateIf((_, v) => v !== null) @Matches(MONTH) endMonth?: string | null;
  @IsOptional() @Transform(blankToNull) @ValidateIf((_, v) => v !== null) @IsString() @MaxLength(500) comment?: string | null;
}

export class UpdateTemplateDto {
  @IsOptional() @ValidateIf((_, v) => v !== null) @IsUUID() branchId?: string | null;
  @IsOptional() @IsUUID() categoryId?: string;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0.01) @Max(1_000_000_000) amount?: number;
  @IsOptional() @IsInt() @Min(1) @Max(31) dayOfMonth?: number;
  @IsOptional() @Matches(MONTH) startMonth?: string;
  @IsOptional() @ValidateIf((_, v) => v !== null) @Matches(MONTH) endMonth?: string | null;
  @IsOptional() @Transform(blankToNull) @ValidateIf((_, v) => v !== null) @IsString() @MaxLength(500) comment?: string | null;
}

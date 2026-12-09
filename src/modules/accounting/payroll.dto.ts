import { Transform } from 'class-transformer';
import { IsIn, IsNumber, IsOptional, IsString, IsUUID, Matches, Max, MaxLength, Min, ValidateIf } from 'class-validator';

import { ENTRY_KINDS, RATE_KINDS } from './payroll';

const blankToNull = ({ value }: { value: unknown }) => (typeof value === 'string' ? (value.trim() === '' ? null : value.trim()) : value);
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

/** A new rate from a date. The history stays: nothing is overwritten. */
export class SalaryRateDto {
  /** The client's id: a retried POST finds the rate it already made. */
  @IsOptional() @IsUUID() id?: string;
  /** Omitted — the branch in view. A company owner names one. */
  @IsOptional() @IsUUID() branchId?: string;
  @IsUUID() userId!: string;
  /** MONTHLY — per month; HOURLY — per hour of «Рабочее время»; NONE — no pay from that day. */
  @IsIn(RATE_KINDS as unknown as string[]) kind!: string;
  /** Ignored for NONE. */
  @ValidateIf((o: SalaryRateDto) => o.kind !== 'NONE') @IsNumber({ maxDecimalPlaces: 2 }) @Min(0.01) @Max(1_000_000_000) amount?: number;
  /** YYYY-MM-DD, the first day it pays. */
  @Matches(DAY) effectiveFrom!: string;
  @IsOptional() @Transform(blankToNull) @ValidateIf((_, v) => v !== null) @IsString() @MaxLength(500) comment?: string | null;
}

/** A payout, bonus or deduction for one month. */
export class PayrollEntryDto {
  @IsOptional() @IsUUID() id?: string;
  @IsOptional() @IsUUID() branchId?: string;
  @IsUUID() userId!: string;
  /** The payroll month, YYYY-MM. */
  @Matches(MONTH) month!: string;
  @IsIn(ENTRY_KINDS as unknown as string[]) kind!: string;
  @IsNumber({ maxDecimalPlaces: 2 }) @Min(0.01) @Max(1_000_000_000) amount!: number;
  /** The day the money left (payout) or the entry was made; default today. */
  @IsOptional() @Matches(DAY) date?: string;
  /** Required for a bonus or a deduction. */
  @IsOptional() @Transform(blankToNull) @ValidateIf((_, v) => v !== null) @IsString() @MaxLength(500) comment?: string | null;
}

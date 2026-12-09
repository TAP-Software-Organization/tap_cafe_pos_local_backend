import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsIn,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  Min,
  MinLength,
  ValidateIf,
  ValidateNested,
} from 'class-validator';

/// A guest who is not in the book yet: written into `customers` as the debt
/// is recorded, so the next debt finds them.
export class NewDebtorCustomerDto {
  @ApiProperty({ maxLength: 50 })
  @IsString()
  @MinLength(1)
  @MaxLength(50)
  fullName!: string;

  @ApiPropertyOptional({ maxLength: 20 })
  @IsOptional()
  @IsString()
  @Matches(/^\+?[0-9 ()-]{5,20}$/)
  phone?: string;
}

/// POST /orders/:id/debt — close the bill as owed by a customer or one of the staff.
export class CloseAsDebtDto {
  @ApiProperty({ enum: ['CUSTOMER', 'STAFF'] })
  @IsIn(['CUSTOMER', 'STAFF'])
  debtorKind!: 'CUSTOMER' | 'STAFF';

  /// A customer of this branch or a staff user. Leave out with `newCustomer`.
  @ApiPropertyOptional()
  @ValidateIf((o) => o.debtorKind === 'STAFF' || o.newCustomer === undefined)
  @IsUUID()
  debtorId?: string;

  @ApiPropertyOptional({ type: NewDebtorCustomerDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => NewDebtorCustomerDto)
  newCustomer?: NewDebtorCustomerDto;

  @ApiPropertyOptional({ maxLength: 250 })
  @IsOptional()
  @IsString()
  @MaxLength(250)
  note?: string;
}

/// POST /debts/:id/transfer — put what is still owed on someone else, or on
/// someone at all if the debt was unlinked. The reason is required: it goes
/// into the journal with who moved it and from whom.
export class TransferDebtDto {
  @ApiProperty({ enum: ['CUSTOMER', 'STAFF'] })
  @IsIn(['CUSTOMER', 'STAFF'])
  debtorKind!: 'CUSTOMER' | 'STAFF';

  /// A customer of this branch or a staff user. Leave out with `newCustomer`.
  @ApiPropertyOptional()
  @ValidateIf((o) => o.debtorKind === 'STAFF' || o.newCustomer === undefined)
  @IsUUID()
  debtorId?: string;

  @ApiPropertyOptional({ type: NewDebtorCustomerDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => NewDebtorCustomerDto)
  newCustomer?: NewDebtorCustomerDto;

  @ApiProperty({ maxLength: 250 })
  @IsString()
  @Matches(/\S/, { message: 'reason is required' })
  @MaxLength(250)
  reason!: string;
}

/// POST /debts/:id/unlink — the debt stays the order's, owed by nobody yet.
export class UnlinkDebtDto {
  @ApiProperty({ maxLength: 250 })
  @IsString()
  @Matches(/\S/, { message: 'reason is required' })
  @MaxLength(250)
  reason!: string;
}

/// POST /debts/:id/payments — money towards a debt, in the shift open now.
export class RepayDebtDto {
  @ApiProperty({ enum: ['CASH', 'CARD'] })
  @IsIn(['CASH', 'CARD'])
  type!: 'CASH' | 'CARD';

  @ApiProperty({ minimum: 0.01 })
  @IsNumber()
  @Min(0.01)
  amount!: number;
}

export class DebtQueryDto {
  /// open (default) — still owed; closed — paid off; all.
  @ApiPropertyOptional({ enum: ['open', 'closed', 'all'] })
  @IsOptional()
  @IsIn(['open', 'closed', 'all'])
  status?: 'open' | 'closed' | 'all';

  /// NONE — debts unlinked from anybody (debtor_id is null).
  @ApiPropertyOptional({ enum: ['CUSTOMER', 'STAFF', 'NONE'] })
  @IsOptional()
  @IsIn(['CUSTOMER', 'STAFF', 'NONE'])
  debtorKind?: 'CUSTOMER' | 'STAFF' | 'NONE';

  /// Name or phone, any part.
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(60)
  q?: string;
}

export class DebtorSearchDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(60)
  q?: string;
}

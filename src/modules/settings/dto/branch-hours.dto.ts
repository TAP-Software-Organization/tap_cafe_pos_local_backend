import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';

/// One range of one weekday. A day may hold several (lunch break), and a
/// range whose close is not after its open runs past midnight.
export class BranchHoursRowDto {
  @ApiProperty({ minimum: 0, maximum: 6, description: '0 is Sunday' })
  @IsInt()
  @Min(0)
  @Max(6)
  weekday!: number;

  @ApiProperty({ example: '09:00' })
  @IsString()
  @Matches(/^([01]\d|2[0-3]):[0-5]\d$/, { message: 'opensAt must be HH:MM' })
  opensAt!: string;

  @ApiProperty({ example: '23:00' })
  @IsString()
  @Matches(/^([01]\d|2[0-3]):[0-5]\d$/, { message: 'closesAt must be HH:MM' })
  closesAt!: string;

  @ApiPropertyOptional({ description: 'Shut all day; the times are then ignored' })
  @IsOptional()
  @IsBoolean()
  isClosed?: boolean;
}

/// The whole week at once.
///
/// Replacing the lot rather than patching a day keeps the overlap check
/// honest: whether two ranges collide can only be answered about a day as a
/// whole, and a per-day endpoint would have to re-read the rest anyway.
export class SetBranchHoursDto {
  @ApiProperty({ type: [BranchHoursRowDto] })
  @IsArray()
  @ArrayMaxSize(21)
  @ValidateNested({ each: true })
  @Type(() => BranchHoursRowDto)
  hours!: BranchHoursRowDto[];
}

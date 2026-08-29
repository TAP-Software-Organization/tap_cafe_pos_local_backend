import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString, MaxLength, MinLength } from 'class-validator';

export class CloseOrderDto {
  /// Why the rest of the bill will never be collected.
  ///
  /// Required only when the order is short. A fully-paid bill closes on its
  /// own and has nothing to explain, so the field stays optional here and the
  /// service decides — otherwise every ordinary close would have to send an
  /// empty string.
  @ApiPropertyOptional({
    maxLength: 250,
    description:
      'Why the shortfall is being written off. Required when the order is not fully paid.',
    example: 'Админ ресторана поел в долг',
  })
  @IsOptional()
  @IsString()
  @MinLength(3)
  @MaxLength(250)
  writeOffReason?: string;
}

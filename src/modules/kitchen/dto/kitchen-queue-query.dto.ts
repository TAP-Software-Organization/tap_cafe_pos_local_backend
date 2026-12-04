import { Transform } from 'class-transformer';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsOptional, IsUUID } from 'class-validator';

export class KitchenQueueQueryDto {
  @ApiPropertyOptional({
    description:
      'Only the work that belongs to this station. Omit on a single-screen kitchen to see every station at once.',
  })
  @IsOptional()
  @IsUUID()
  stationId?: string;

  /// Also what was cancelled in the last few minutes: orders called off after
  /// the kitchen had them (`cancelled: true` on the ticket) and single lines
  /// taken off (`cancelled: true` on the line). Off by default, so a kitchen
  /// screen from before this never sees a cancelled order it would put up as
  /// work.
  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @Transform(({ value }) => value === true || value === 'true' || value === '1')
  @IsBoolean()
  includeCancelled?: boolean;

  /// Also the lines this station gets on paper as a dish's extra station
  /// (card #176), marked `viewOnly`: their main station says when they are
  /// ready. Off by default, so a kitchen screen from before #176 never sees a
  /// line it could mark ready for somebody else.
  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @Transform(({ value }) => value === true || value === 'true' || value === '1')
  @IsBoolean()
  includeShared?: boolean;
}

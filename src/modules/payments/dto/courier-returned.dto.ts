import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsOptional } from 'class-validator';

export class CourierReturnedDto {
  /// What happens to the order once the courier has their money back.
  ///
  /// true (the default): the food is back and nobody is taking it again — the
  /// order is cancelled. false: it goes to another courier — the order stays
  /// where it is (READY after a failed delivery) so it can be reassigned, and
  /// the new courier pays at pickup. Either way the first courier's money goes
  /// back the same way, so no courier ever owes another.
  @ApiPropertyOptional({
    default: true,
    description:
      'true — cancel the order; false — keep it for another courier (refund only)',
  })
  @IsOptional()
  @IsBoolean()
  cancel?: boolean;
}

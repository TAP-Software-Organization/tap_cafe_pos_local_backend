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

  /// «Клиент не взял заказ», said at the till (4 Dec 2026).
  ///
  /// Not every courier uses the app, and only the app could ever mark a run
  /// failed — so a courier without it came back with the food, the guest
  /// having not picked up the phone or turned it away at the door, and the
  /// till had no way to give the money back or take the order off. With this
  /// the cashier says it: the run is marked FAILED here (unless it already
  /// is), the courier is paid back as for any failed delivery, and the order
  /// is cancelled with that reason. A run already handed over is refused.
  /// Optional: a till from before this never sends it and nothing changes.
  @ApiPropertyOptional({
    default: false,
    description:
      'The guest did not take the order (no answer / refused at the door), said by the cashier ' +
      'for a courier without the app: marks the run FAILED first.',
  })
  @IsOptional()
  @IsBoolean()
  notTaken?: boolean;
}

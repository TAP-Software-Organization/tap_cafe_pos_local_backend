import { IsUUID } from 'class-validator';

/** Attach (or re-attach) a specific courier to a delivery order. The courier is
 *  then notified on the remote and accepts or rejects. */
export class AssignCourierDto {
  @IsUUID()
  orderId!: string;

  @IsUUID()
  courierId!: string;
}

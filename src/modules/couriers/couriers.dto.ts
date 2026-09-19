import { IsBoolean, IsIn, IsOptional, IsString, MinLength, IsUUID } from 'class-validator';

/** Attach (or re-attach) a specific courier to a delivery order. The courier is
 *  then notified on the remote and accepts or rejects. */
export class AssignCourierDto {
  @IsUUID()
  orderId!: string;

  @IsUUID()
  courierId!: string;
}

/** Create a courier: a login account (phone + password) plus a courier profile.
 *  Both rows sync up to the remote, so the courier can then sign in to the
 *  (internet-reachable) courier app. */
export class CreateCourierDto {
  @IsString()
  @MinLength(1)
  name!: string;

  @IsString()
  @MinLength(4)
  phone!: string;

  @IsString()
  @MinLength(4)
  password!: string;

  @IsOptional()
  @IsIn(['BIKE', 'CAR', 'FOOT', 'ON_FOOT'])
  vehicle?: string;
}

export class UpdateCourierDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  name?: string;

  @IsOptional()
  @IsIn(['BIKE', 'CAR', 'FOOT', 'ON_FOOT'])
  vehicle?: string;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @IsOptional()
  @IsString()
  @MinLength(4)
  password?: string;
}

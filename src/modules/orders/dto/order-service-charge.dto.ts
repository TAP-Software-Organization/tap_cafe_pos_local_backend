import { ApiProperty } from '@nestjs/swagger';
import { IsUUID } from 'class-validator';

/// Какую услугу из справочника филиала поставить на заказ.
export class AddOrderServiceChargeDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  serviceChargeId!: string;
}

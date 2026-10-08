import { ApiProperty } from '@nestjs/swagger';
import { IsNumber, Min } from 'class-validator';

/// What the cashier says the table should cost on this bill.
export class SetBookingFeeDto {
  @ApiProperty({ minimum: 0, description: 'Zero removes the charge' })
  @IsNumber()
  @Min(0)
  bookingFee!: number;
}

import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsNumber, IsOptional, IsString, Min, MinLength } from 'class-validator';

export class RefundPaymentDto {
  @ApiPropertyOptional({ description: 'Defaults to the full remaining refundable balance' })
  @IsOptional()
  @IsNumber()
  @Min(0.01)
  amount?: number;

  @ApiProperty()
  @IsString()
  @MinLength(1)
  reason!: string;
}

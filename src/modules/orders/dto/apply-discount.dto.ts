import { ApiProperty } from '@nestjs/swagger';
import { IsIn, IsNumber, Min } from 'class-validator';

export class ApplyDiscountDto {
  @ApiProperty({ enum: ['PERCENT', 'FIXED'] })
  @IsIn(['PERCENT', 'FIXED'])
  discountType!: 'PERCENT' | 'FIXED';

  @ApiProperty({ minimum: 0 })
  @IsNumber()
  @Min(0)
  discountValue!: number;
}

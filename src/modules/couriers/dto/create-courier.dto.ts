import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional, IsString, Length, MaxLength } from 'class-validator';

export const VEHICLE_TYPES = ['BIKE', 'CAR', 'ON_FOOT'] as const;
export type VehicleTypeValue = (typeof VEHICLE_TYPES)[number];

export class CreateCourierDto {
  @ApiProperty({
    example: '+99362001005',
    description:
      'Phone of the courier. An account on this number is reused; otherwise one is created.',
  })
  @IsString()
  @MaxLength(20)
  phone!: string;

  @ApiPropertyOptional({ maxLength: 50, example: 'Merdan' })
  @IsOptional()
  @IsString()
  @MaxLength(50)
  username?: string;

  @ApiProperty({ enum: VEHICLE_TYPES })
  @IsIn(VEHICLE_TYPES)
  vehicleType!: VehicleTypeValue;

  @ApiPropertyOptional({
    example: '4321',
    minLength: 4,
    maxLength: 6,
    description:
      'Only for a courier who also signs in somewhere. Left out, the account carries no PIN.',
  })
  @IsOptional()
  @IsString()
  @Length(4, 6)
  initialPin?: string;
}

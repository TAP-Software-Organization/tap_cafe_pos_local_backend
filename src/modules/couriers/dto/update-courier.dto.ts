import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsIn, IsOptional, IsString, MaxLength } from 'class-validator';
import { VEHICLE_TYPES } from './create-courier.dto';
import type { VehicleTypeValue } from './create-courier.dto';

export class UpdateCourierDto {
  @ApiPropertyOptional({ maxLength: 50 })
  @IsOptional()
  @IsString()
  @MaxLength(50)
  username?: string;

  @ApiPropertyOptional({ enum: VEHICLE_TYPES })
  @IsOptional()
  @IsIn(VEHICLE_TYPES)
  vehicleType?: VehicleTypeValue;

  @ApiPropertyOptional({ description: 'Off takes the courier out of the picker entirely.' })
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @ApiPropertyOptional({ description: 'Whether the courier can take a run right now.' })
  @IsOptional()
  @IsBoolean()
  isAvailable?: boolean;
}

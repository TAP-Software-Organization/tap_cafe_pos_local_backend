import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsOptional } from 'class-validator';

export class UpdateStaffDto {
  @ApiPropertyOptional({ description: 'false deactivates the account at this branch; true reactivates' })
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

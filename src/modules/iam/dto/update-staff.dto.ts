import { ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsBoolean,
  IsOptional,
  IsString,
  Length,
  Matches,
  MaxLength,
} from 'class-validator';

export class UpdateStaffDto {
  @ApiPropertyOptional({ description: 'false deactivates the account at this branch; true reactivates' })
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @ApiPropertyOptional({ maxLength: 50, example: 'Aman Amanow', description: 'The name shown on the floor' })
  @IsOptional()
  @IsString()
  @MaxLength(50)
  username?: string;

  @ApiPropertyOptional({ example: '+99362001005', description: 'The phone they sign in with' })
  @IsOptional()
  @IsString()
  @Matches(/^\+?[0-9]{7,19}$/, { message: 'phone must be 7-19 digits, optionally starting with +' })
  phone?: string;

  @ApiPropertyOptional({ description: 'Move them to another BRANCH-scoped role' })
  @IsOptional()
  @IsString()
  roleId?: string;

  @ApiPropertyOptional({
    example: '4321',
    minLength: 4,
    maxLength: 6,
    description: 'A new PIN, which they are asked to change at the next sign-in',
  })
  @IsOptional()
  @IsString()
  @Length(4, 6)
  @Matches(/^[0-9]+$/, { message: 'newPin must be digits' })
  newPin?: string;

  @ApiPropertyOptional({
    minLength: 8,
    maxLength: 72,
    description: 'A new password, for the admin sign-in on the till and the cabinet',
  })
  @IsOptional()
  @IsString()
  @Length(8, 72)
  newPassword?: string;
}

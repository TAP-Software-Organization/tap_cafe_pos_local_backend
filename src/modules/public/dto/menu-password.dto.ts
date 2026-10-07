import { ApiProperty } from '@nestjs/swagger';
import { IsString, MaxLength, MinLength } from 'class-validator';

/// What a waiter types into a menu tablet to reach the controls hidden
/// behind the logo.
export class MenuPasswordDto {
  @ApiProperty({ minLength: 1, maxLength: 64 })
  @IsString()
  @MinLength(1)
  @MaxLength(64)
  password!: string;
}

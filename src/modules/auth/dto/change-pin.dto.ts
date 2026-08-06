import { ApiProperty } from '@nestjs/swagger';
import { IsString, Length } from 'class-validator';

export class ChangePinDto {
  @ApiProperty({ description: 'The PIN the user currently signs in with' })
  @IsString()
  @Length(4, 6)
  currentPin!: string;

  @ApiProperty({ example: '2468', minLength: 4, maxLength: 6 })
  @IsString()
  @Length(4, 6)
  newPin!: string;
}

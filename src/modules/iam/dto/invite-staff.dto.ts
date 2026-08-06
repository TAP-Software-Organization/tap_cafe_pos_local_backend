import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString, Length, MaxLength } from 'class-validator';

export class InviteStaffDto {
  @ApiProperty({ example: '+99312000010' })
  @IsString()
  phone!: string;

  @ApiPropertyOptional({ maxLength: 50, example: 'Waiter Two' })
  @IsOptional()
  @IsString()
  @MaxLength(50)
  username?: string;

  @ApiProperty({ description: 'A Role id, e.g. from GET /iam/roles — always applied at the caller\'s own branch' })
  @IsString()
  roleId!: string;

  @ApiProperty({ example: '4321', minLength: 4, maxLength: 6 })
  @IsString()
  @Length(4, 6)
  initialPin!: string;
}

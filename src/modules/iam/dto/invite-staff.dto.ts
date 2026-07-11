import { ApiProperty } from '@nestjs/swagger';
import { IsString, Length } from 'class-validator';

export class InviteStaffDto {
  @ApiProperty({ example: '+99312000010' })
  @IsString()
  phone!: string;

  @ApiProperty({ description: 'A Role id, e.g. from GET /iam/roles — always applied at the caller\'s own branch' })
  @IsString()
  roleId!: string;

  @ApiProperty({ example: '4321', minLength: 4, maxLength: 6 })
  @IsString()
  @Length(4, 6)
  initialPin!: string;
}

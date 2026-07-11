import { ApiProperty } from '@nestjs/swagger';
import { IsBoolean, IsString } from 'class-validator';

export class UpsertOverrideDto {
  @ApiProperty({ description: 'A Permission id, e.g. from GET /iam/permissions' })
  @IsString()
  permissionId!: string;

  @ApiProperty({
    description: "true grants a permission the role doesn't have by default; false explicitly denies one it does",
  })
  @IsBoolean()
  isGranted!: boolean;
}

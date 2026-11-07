import { ApiProperty } from '@nestjs/swagger';
import { IsString, MaxLength } from 'class-validator';

/// The same `{ payload, signature }` the cloud serves, for a cafe that has been
/// offline too long to fetch it.
export class ImportLicenceDto {
  @ApiProperty({ description: 'The signed JSON text, exactly as issued' })
  @IsString()
  @MaxLength(4096)
  payload!: string;

  @ApiProperty({ description: 'Ed25519 signature over payload, base64' })
  @IsString()
  @MaxLength(256)
  signature!: string;
}

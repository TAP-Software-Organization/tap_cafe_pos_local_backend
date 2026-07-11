import { IsString, Length } from 'class-validator';

export class PinLoginDto {
  @IsString()
  phone!: string;

  @IsString()
  @Length(4, 6)
  pin!: string;
}

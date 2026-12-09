import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsDateString, IsEmail, IsOptional, IsString, Length } from 'class-validator';

export class CreateCustomerDto {
  @ApiProperty({ description: 'Как его зовут — то, чем кассир его окликнет' })
  @IsString()
  @Length(1, 50)
  fullName!: string;

  @ApiPropertyOptional({ description: 'Номер: по нему гостя узнают в следующий раз' })
  @IsOptional()
  @IsString()
  @Length(0, 20)
  phone?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsEmail()
  email?: string;

  @ApiPropertyOptional({ description: 'ГГГГ-ММ-ДД' })
  @IsOptional()
  @IsDateString()
  birthday?: string;

  @ApiPropertyOptional({ description: 'Куда везти. Обычно пишется сама закрытой доставкой' })
  @IsOptional()
  @IsString()
  @Length(0, 500)
  address?: string;

  @ApiPropertyOptional({ description: 'Что про него помнить: «без лука», «столик у окна»' })
  @IsOptional()
  @IsString()
  @Length(0, 500)
  notes?: string;
}

export class UpdateCustomerDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(1, 50) fullName?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(0, 20) phone?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() email?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() birthday?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(0, 500) address?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(0, 500) notes?: string;
}

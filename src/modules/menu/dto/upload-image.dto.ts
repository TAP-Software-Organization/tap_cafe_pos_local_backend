import { ApiProperty } from '@nestjs/swagger';
import { IsIn, IsString } from 'class-validator';
import { IMAGE_FOLDERS, type ImageFolder } from '../image-folder';

export class UploadImageDto {
  @ApiProperty({ enum: IMAGE_FOLDERS, description: 'Target folder under public/images/' })
  @IsString()
  @IsIn(IMAGE_FOLDERS)
  folder!: ImageFolder;
}

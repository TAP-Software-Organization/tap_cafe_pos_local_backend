import { PartialType } from '@nestjs/swagger';
import { CreatePromotionDto } from './create-promotion.dto';

/// Every field optional. When `targets` is provided it replaces the promotion's
/// target set wholesale; omit it to leave targets untouched.
export class UpdatePromotionDto extends PartialType(CreatePromotionDto) {}

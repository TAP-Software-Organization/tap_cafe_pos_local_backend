import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsOptional } from 'class-validator';

/// The test button's body. Empty — what every till before the test page
/// sends — asks the printer how it is and prints nothing.
export class PrinterTestDto {
  @ApiPropertyOptional({
    default: false,
    description: 'Also print a test page laid out for the paper width the printer is set to',
  })
  @IsOptional()
  @IsBoolean()
  print?: boolean;
}

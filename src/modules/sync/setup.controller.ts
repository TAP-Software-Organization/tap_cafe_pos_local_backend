import { Body, Controller, Get, Post } from '@nestjs/common';
import { IsOptional, IsString, MinLength } from 'class-validator';
import { ProvisioningService } from './provisioning.service';

class ProvisionDto {
  @IsString() username!: string;
  @IsString() @MinLength(4) password!: string;
  @IsOptional() @IsString() branchId?: string;
}

/**
 * Frontend-facing setup for a local box: sign in with the branch owner's
 * credentials and the box binds itself to that branch and pulls its data.
 */
@Controller('setup')
export class SetupController {
  constructor(private readonly provisioning: ProvisioningService) {}

  @Post('provision')
  provision(@Body() dto: ProvisionDto) {
    return this.provisioning.provision(dto);
  }

  @Get('status')
  status() {
    return this.provisioning.status();
  }
}

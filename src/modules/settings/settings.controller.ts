import { Body, Controller, Get, Patch, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentContext } from '../../common/decorators/current-context.decorator';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { AuthGuard } from '../../common/guards/auth.guard';
import { PermissionGuard } from '../../common/guards/permission.guard';
import type { RequestContext } from '../../common/types/request-context';
import { UpdateBranchSettingsDto } from './dto/update-settings.dto';
import { SettingsService } from './settings.service';

@ApiTags('settings')
@ApiBearerAuth()
@UseGuards(AuthGuard, PermissionGuard)
@Controller('settings')
export class SettingsController {
  constructor(private readonly settingsService: SettingsService) {}

  @Get()
  @RequirePermission('orders.view')
  @ApiOperation({ summary: "This branch's settings" })
  get(@CurrentContext() ctx: RequestContext) {
    return this.settingsService.get(ctx);
  }

  @Post('receipt-preview')
  @RequirePermission('settings.manage')
  @ApiOperation({
    summary: 'A sample bill, laid out exactly as the printer would set it',
    description:
      'Takes the same body as PATCH /settings, so the console can show an ' +
      'edit before it is saved. Fields left out fall back to what the branch ' +
      'has stored.',
  })
  receiptPreview(
    @CurrentContext() ctx: RequestContext,
    @Body() dto: UpdateBranchSettingsDto,
  ) {
    return this.settingsService.receiptPreview(ctx, dto);
  }

  @Post('receipt-printer/test')
  @RequirePermission('settings.manage')
  @ApiOperation({ summary: 'Ask the receipt printer how it is — paper, cover, errors' })
  testReceiptPrinter(@CurrentContext() ctx: RequestContext) {
    return this.settingsService.testReceiptPrinter(ctx);
  }

  @Patch()
  @RequirePermission('settings.manage')
  @ApiOperation({ summary: 'Change the service charge, discount cap, or receipt printer' })
  update(@CurrentContext() ctx: RequestContext, @Body() dto: UpdateBranchSettingsDto) {
    return this.settingsService.update(ctx, dto);
  }
}

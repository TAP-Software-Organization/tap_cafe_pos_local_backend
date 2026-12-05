import { Body, Controller, Delete, Get, Param, Patch, Post, Put, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentContext } from '../../common/decorators/current-context.decorator';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { AuthGuard } from '../../common/guards/auth.guard';
import { PermissionGuard } from '../../common/guards/permission.guard';
import type { RequestContext } from '../../common/types/request-context';
import { SetBranchHoursDto } from './dto/branch-hours.dto';
import { UpdateBranchSettingsDto } from './dto/update-settings.dto';
import {
  CreateServiceChargeDto,
  UpdateServiceChargeDto,
} from './dto/service-charge.dto';
import { SettingsService } from './settings.service';
import {
  CreateReceiptPrinterDto,
  UpdateReceiptPrinterDto,
} from './dto/receipt-printer.dto';
import { PrinterTestDto } from '../kitchen/dto/printer-test.dto';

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

  @Get('hours')
  @RequirePermission('orders.view')
  @ApiOperation({ summary: "The week's opening hours, and whether the doors are open now" })
  hours(@CurrentContext() ctx: RequestContext) {
    return this.settingsService.hours(ctx);
  }

  @Put('hours')
  @RequirePermission('settings.manage')
  @ApiOperation({
    summary: 'Replace the opening hours',
    description:
      'The whole week at once, up to three ranges a day. A range whose close ' +
      'is not after its open runs past midnight.',
  })
  setHours(@CurrentContext() ctx: RequestContext, @Body() dto: SetBranchHoursDto) {
    return this.settingsService.setHours(ctx, dto);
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
  testReceiptPrinter(@CurrentContext() ctx: RequestContext, @Body() dto: PrinterTestDto) {
    return this.settingsService.testReceiptPrinter(ctx, dto?.print === true);
  }

  @Patch()
  @RequirePermission('settings.manage')
  @ApiOperation({ summary:
      'Change the service charge, discount cap, delivery, order channels, ' +
      'booking rules or receipt printer',
  })
  update(@CurrentContext() ctx: RequestContext, @Body() dto: UpdateBranchSettingsDto) {
    return this.settingsService.update(ctx, dto);
  }

  /// Что филиал берёт деньги за, кроме еды: VIP-комната, пробковый сбор,
  /// сервировка. Reading it takes no more than reading an order — the till
  /// needs the list wherever a bill is built — while changing it is a
  /// settings change like any other.
  @Get('service-charges')
  @RequirePermission('orders.view')
  @ApiOperation({ summary: "What this branch charges for besides the food" })
  serviceCharges(@CurrentContext() ctx: RequestContext) {
    return this.settingsService.serviceCharges(ctx);
  }

  @Post('service-charges')
  @RequirePermission('settings.manage')
  @ApiOperation({ summary: 'Add a charge' })
  createServiceCharge(
    @CurrentContext() ctx: RequestContext,
    @Body() dto: CreateServiceChargeDto,
  ) {
    return this.settingsService.createServiceCharge(ctx, dto);
  }

  @Patch('service-charges/:id')
  @RequirePermission('settings.manage')
  @ApiOperation({ summary: 'Change a charge' })
  updateServiceCharge(
    @CurrentContext() ctx: RequestContext,
    @Param('id') id: string,
    @Body() dto: UpdateServiceChargeDto,
  ) {
    return this.settingsService.updateServiceCharge(ctx, id, dto);
  }

  @Delete('service-charges/:id')
  @RequirePermission('settings.manage')
  @ApiOperation({ summary: 'Drop a charge from the list' })
  removeServiceCharge(@CurrentContext() ctx: RequestContext, @Param('id') id: string) {
    return this.settingsService.removeServiceCharge(ctx, id);
  }

  @Get('receipt-printers')
  @RequirePermission('orders.view')
  @ApiOperation({ summary: "The branch's receipt printers — each till picks its own" })
  listReceiptPrinters(@CurrentContext() ctx: RequestContext) {
    return this.settingsService.listReceiptPrinters(ctx);
  }

  @Post('receipt-printers')
  @RequirePermission('settings.manage')
  @ApiOperation({ summary: 'Add a receipt printer' })
  createReceiptPrinter(@CurrentContext() ctx: RequestContext, @Body() dto: CreateReceiptPrinterDto) {
    return this.settingsService.createReceiptPrinter(ctx, dto);
  }

  @Patch('receipt-printers/:id')
  @RequirePermission('settings.manage')
  @ApiOperation({ summary: 'Change a receipt printer' })
  updateReceiptPrinter(
    @CurrentContext() ctx: RequestContext,
    @Param('id') id: string,
    @Body() dto: UpdateReceiptPrinterDto,
  ) {
    return this.settingsService.updateReceiptPrinter(ctx, id, dto);
  }

  @Delete('receipt-printers/:id')
  @RequirePermission('settings.manage')
  @ApiOperation({ summary: 'Remove a receipt printer' })
  removeReceiptPrinter(@CurrentContext() ctx: RequestContext, @Param('id') id: string) {
    return this.settingsService.removeReceiptPrinter(ctx, id);
  }

  @Post('receipt-printers/:id/test')
  @RequirePermission('orders.view')
  @ApiOperation({ summary: 'Ask one receipt printer how it is; with print, print a test page' })
  testReceiptPrinterById(
    @CurrentContext() ctx: RequestContext,
    @Param('id') id: string,
    @Body() dto: PrinterTestDto,
  ) {
    return this.settingsService.testReceiptPrinterById(ctx, id, dto?.print === true);
  }
}

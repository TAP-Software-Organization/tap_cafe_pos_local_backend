import { Body, Controller, Get, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '../../common/guards/auth.guard';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { CurrentContext } from '../../common/decorators/current-context.decorator';
import type { RequestContext } from '../../common/types/request-context';
import { ShiftsService } from './shifts.service';
import { OpenShiftDto } from './dto/open-shift.dto';
import { CloseShiftDto } from './dto/close-shift.dto';

@ApiTags('shifts')
@Controller('shifts')
@UseGuards(AuthGuard)
@ApiBearerAuth()
export class ShiftsController {
  constructor(private readonly shiftsService: ShiftsService) {}

  @Get('current')
  @ApiOperation({ summary: 'The branch\'s currently open shift, or null' })
  getCurrentShift(@CurrentContext() ctx: RequestContext) {
    return this.shiftsService.currentShiftView(ctx);
  }

  @Post('open')
  @UseGuards(PermissionGuard)
  @RequirePermission('shifts.open')
  @ApiOperation({ summary: 'Open a shift for this branch' })
  openShift(@CurrentContext() ctx: RequestContext, @Body() dto: OpenShiftDto) {
    return this.shiftsService.openShift(ctx, dto);
  }

  @Post('close')
  @UseGuards(PermissionGuard)
  @RequirePermission('shifts.close')
  @ApiOperation({ summary: 'Close the branch\'s open shift' })
  closeShift(@CurrentContext() ctx: RequestContext, @Body() dto: CloseShiftDto) {
    return this.shiftsService.closeShift(ctx, dto);
  }
}

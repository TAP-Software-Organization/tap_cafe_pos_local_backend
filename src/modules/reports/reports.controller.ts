import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '../../common/guards/auth.guard';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { CurrentContext } from '../../common/decorators/current-context.decorator';
import type { RequestContext } from '../../common/types/request-context';
import { ReportsService } from './reports.service';
import { ReportQueryDto } from './dto/report-query.dto';

@ApiTags('reports')
@Controller('reports')
@UseGuards(AuthGuard, PermissionGuard)
@ApiBearerAuth()
export class ReportsController {
  constructor(private readonly reports: ReportsService) {}

  @Get('summary')
  @RequirePermission('reports.view')
  @ApiOperation({
    summary: 'Everything the summary screen shows for a period, in one answer',
  })
  summary(@CurrentContext() ctx: RequestContext, @Query() query: ReportQueryDto) {
    return this.reports.summary(ctx, query.period ?? 'today');
  }
}

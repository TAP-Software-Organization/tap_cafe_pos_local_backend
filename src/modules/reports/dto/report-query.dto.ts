import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional } from 'class-validator';

/// What a manager actually asks: how is today going, how was the week, how
/// was the month. Anything finer is a question for the orders list, which can
/// already be filtered by date.
export const REPORT_PERIODS = ['today', 'week', 'month'] as const;

export type ReportPeriod = (typeof REPORT_PERIODS)[number];

export class ReportQueryDto {
  @ApiPropertyOptional({ enum: REPORT_PERIODS, default: 'today' })
  @IsOptional()
  @IsIn(REPORT_PERIODS)
  period?: ReportPeriod;
}

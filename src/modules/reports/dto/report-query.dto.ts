import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional } from 'class-validator';

/// What a manager actually asks: how is today going, how was the week, how
/// was the month, and how has it gone altogether. Anything finer is a question
/// for the orders list, which can already be filtered by date.
///
/// 'all' is not a fixed length: it starts at the branch's first closed bill,
/// so the window the screen prints is the cafe's own history rather than a
/// round number of days.
export const REPORT_PERIODS = ['today', 'week', 'month', 'all'] as const;

export type ReportPeriod = (typeof REPORT_PERIODS)[number];

export class ReportQueryDto {
  @ApiPropertyOptional({ enum: REPORT_PERIODS, default: 'today' })
  @IsOptional()
  @IsIn(REPORT_PERIODS)
  period?: ReportPeriod;
}

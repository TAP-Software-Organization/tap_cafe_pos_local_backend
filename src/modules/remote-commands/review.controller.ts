import { Body, Controller, Get, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsIn, IsInt, IsOptional, IsString, IsUUID, Matches, MaxLength } from 'class-validator';
import { AuthGuard } from '../../common/guards/auth.guard';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { CurrentContext } from '../../common/decorators/current-context.decorator';
import type { RequestContext } from '../../common/types/request-context';
import { PrismaService } from '../../common/prisma/prisma.service';
import { loadReviewQueue, REVIEW_KINDS, reviewPeriod, type ReviewFilter } from './review-queue';
import { REVIEW_STATUSES } from './box-command-kinds';
import { RemoteCommandExecutor } from './remote-command.executor';

export class ReviewMarkDto {
  @IsString()
  @MaxLength(120)
  @Matches(/^[a-z-]+:[0-9a-f-]{36}$/i)
  key!: string;

  @IsIn(REVIEW_STATUSES)
  status!: 'CHECKED' | 'QUESTION';

  @IsOptional()
  @IsString()
  @MaxLength(400)
  note?: string;

  @IsOptional()
  @IsUUID()
  orderId?: string;

  @IsOptional()
  @IsInt()
  orderNumber?: number;
}

/**
 * «На проверке» на кассе (8 дек 2026): скидки, отмены после кухни, списания,
 * снятые услуги, закрытые без денег, возвраты — для админа, после дела.
 * Та же очередь, что в кабинете (review-queue.ts одинаков в обоих репо).
 */
@ApiTags('review')
@Controller('review')
@UseGuards(AuthGuard, PermissionGuard)
@ApiBearerAuth()
export class ReviewController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly executor: RemoteCommandExecutor,
  ) {}

  @Get()
  @RequirePermission('reports.view')
  @ApiOperation({ summary: 'Что админу проверить: filter=open|checked|question|reviewed|all, from/to ISO' })
  list(
    @CurrentContext() ctx: RequestContext,
    @Query('filter') filter?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('kind') kind?: string,
  ) {
    const f = (['open', 'checked', 'question', 'reviewed', 'all'] as const).includes(filter as ReviewFilter) ? (filter as ReviewFilter) : 'open';
    const kinds = kind ? kind.split(',').filter((k) => (REVIEW_KINDS as readonly string[]).includes(k)) : undefined;
    return loadReviewQueue(this.prisma, { branchId: ctx.branchId, ...reviewPeriod(from, to), filter: f, kinds });
  }

  @Post('mark')
  @RequirePermission('reports.view')
  @ApiOperation({ summary: '«Проверено» или «Вопрос» с заметкой' })
  async mark(@CurrentContext() ctx: RequestContext, @Body() dto: ReviewMarkDto) {
    await this.executor.markReview(ctx, { ...dto, note: dto.note?.trim() || undefined });
    return { ok: true };
  }
}

import { Controller, Get, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '../../common/guards/auth.guard';
import { CurrentContext } from '../../common/decorators/current-context.decorator';
import type { RequestContext } from '../../common/types/request-context';
import { PresenceTracker } from './presence-tracker.service';
import { StaffPresenceService } from './staff-presence.service';

/**
 * Рабочее время on the box (card #171).
 *
 * `check-in` / `check-out` are the «Пришёл» / «Ушёл» buttons for the waiter
 * app; no released app calls them yet. `now` is «кто сейчас на смене» for the
 * till; `me` is one person's own state. Every signed-in member of staff may
 * call all four: they say who is in the room, nothing about money.
 */
@ApiTags('staff-presence')
@Controller('staff-presence')
@UseGuards(AuthGuard)
@ApiBearerAuth()
export class StaffPresenceController {
  constructor(
    private readonly tracker: PresenceTracker,
    private readonly presence: StaffPresenceService,
  ) {}

  @Post('check-in')
  @ApiOperation({ summary: '«Пришёл»: open a stretch of work for the caller' })
  async checkIn(@CurrentContext() ctx: RequestContext) {
    await this.tracker.checkIn(ctx.userId, ctx.branchId);
    return this.presence.me(ctx.userId);
  }

  @Post('check-out')
  @ApiOperation({ summary: '«Ушёл»: close what the caller has open' })
  async checkOut(@CurrentContext() ctx: RequestContext) {
    await this.tracker.checkOut(ctx.userId);
    return this.presence.me(ctx.userId);
  }

  @Get('me')
  @ApiOperation({ summary: "The caller's open stretch and today's minutes" })
  me(@CurrentContext() ctx: RequestContext) {
    return this.presence.me(ctx.userId);
  }

  @Get('now')
  @ApiOperation({ summary: 'Who is at work right now' })
  now(@CurrentContext() ctx: RequestContext) {
    return this.presence.onShift(ctx.branchId);
  }
}

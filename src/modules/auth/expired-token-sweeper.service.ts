import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { PrismaService } from '../../common/prisma/prisma.service';
import { detached } from '../../common/detached';

/// Throws away refresh tokens that have outlived their day.
///
/// A refresh token is replaced on every use, and the one it replaces is kept
/// for a short grace — a client whose answer went missing presents it again
/// (see `AuthService.refresh`), so it cannot be deleted on the spot. Its
/// expiry is shortened to that grace, which is what this sweeper then clears.
///
/// Alongside them pile up the rows nobody came back for at all: a tablet
/// reinstalled, a device that sat in a drawer past its thirty days. All of
/// them are already refused on sight (`expiresAt < now`), so this is
/// housekeeping rather than a fix: without it the table only ever grows, on a
/// box that is never administered by anyone.
@Injectable()
export class ExpiredTokenSweeper implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ExpiredTokenSweeper.name);

  /// Daily. These rows are dead weight, not a risk, so there is nothing to
  /// win by sweeping more often than the shortest thing anyone would notice.
  private readonly everyMs = Number(process.env.TOKEN_SWEEP_INTERVAL_MS ?? 24 * 60 * 60 * 1000);

  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly prisma: PrismaService) {}

  onModuleInit(): void {
    // Once at boot as well: a till is restarted far more often than it is left
    // running for a day, and a box that is power-cycled nightly would
    // otherwise never reach the first tick.
    detached(this.logger, 'token sweep', this.sweep());
    this.timer = setInterval(
      () => detached(this.logger, 'token sweep', this.sweep()),
      this.everyMs,
    );
    // Never the reason the process stays alive.
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /// Returns how many rows went, so a test can see it happen.
  async sweep(): Promise<number> {
    try {
      const { count } = await this.prisma.refreshToken.deleteMany({
        where: { expiresAt: { lt: new Date() } },
      });
      // Silent when there was nothing to do: this runs on every boot, and a
      // line saying "removed 0" on every start is noise that hides the ones
      // that matter.
      if (count > 0) this.logger.log(`removed ${count} expired refresh token(s)`);
      return count;
    } catch (e: any) {
      // Housekeeping must never take the box down with it.
      this.logger.warn(`expired token sweep failed: ${e?.message ?? e}`);
      return 0;
    }
  }
}

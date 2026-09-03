import {
  Body,
  Controller,
  Get,
  Headers,
  Post,
  Query,
  UnauthorizedException,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Inject } from '@nestjs/common';
import { SyncEngineService } from './sync-engine.service';
import { SyncTokensService } from './sync-tokens.service';
import { SYNC_CONFIG } from './sync.config';
import type { SyncConfig } from './sync.config';
import { fromWire, toWire } from './sync.types';
import type { PullResponse, PushRequest, PushResponse } from './sync.types';

/**
 * Sync HTTP surface.
 *   - /sync/status, /sync/conflicts — observability (always on).
 *   - /sync/push, /sync/pull        — the server role (remote). Present here
 *     too so the same module is symmetric and testable; protected by a shared
 *     token so they are inert on a client node with no token configured.
 */
@ApiTags('sync')
@Controller('sync')
export class SyncController {
  constructor(
    private readonly engine: SyncEngineService,
    private readonly tokens: SyncTokensService,
    @Inject(SYNC_CONFIG) private readonly cfg: SyncConfig,
  ) {}

  @Get('status')
  status() {
    return this.engine.getStatus();
  }

  @Get('conflicts')
  async conflicts() {
    return this.engine['prisma'].$queryRawUnsafe(
      `SELECT id::text, table_name, row_pk, losing_origin, losing_op, losing_updated_at, winning_updated_at, detected_at, note
         FROM sync_conflicts ORDER BY id DESC LIMIT 200`,
    );
  }

  // ---- server role (remote) --------------------------------------------

  @Post('push')
  async push(@Headers('authorization') auth: string, @Body() body: PushRequest): Promise<PushResponse> {
    await this.resolveBranch(auth);
    const entries = (body.entries ?? []).map(fromWire);
    const res = await this.engine.apply(entries, body.node);
    return {
      applied: res.applied,
      conflicts: res.conflicts,
      ackId: res.throughId.toString(),
    };
  }

  @Get('pull')
  async pull(
    @Headers('authorization') auth: string,
    @Query('since') since = '0',
    @Query('wait') wait = '0',
    @Query('branch') branch?: string,
  ): Promise<PullResponse> {
    // The credential decides the branch; `branch` is honoured only while the
    // shared secret is still in use, before any per-branch token exists.
    const scoped = await this.resolveBranch(auth);
    const branchId = scoped ?? branch;
    const sinceId = BigInt(since);
    const waitMs = Math.min(Number(wait) || 0, 60) * 1000;
    const deadline = Date.now() + waitMs;

    // Long-poll: return as soon as there's anything, else hold open until the
    // deadline so remote-authored changes reach the client near-instantly.
    // eslint-disable-next-line no-constant-condition
    while (true) {
      const entries = await this.engine.serve(sinceId, undefined, branchId);
      if (entries.length > 0 || Date.now() >= deadline) {
        const nextCursor = entries.length ? entries[entries.length - 1].id : sinceId;
        return { entries: entries.map(toWire), nextCursor: nextCursor.toString() };
      }
      await new Promise((r) => setTimeout(r, 400));
    }
  }

  /**
   * Verifies the credential and returns the branch it speaks for.
   *
   * Callers must scope their query to the returned branch rather than to one
   * the request asked for; that is what stops a cafe reading another's feed.
   */
  private async resolveBranch(auth?: string): Promise<string | null> {
    const token = (auth ?? '').replace(/^Bearer\s+/i, '');
    const resolved = await this.tokens.resolve(token);
    if (!resolved) throw new UnauthorizedException('invalid sync token');
    return resolved.branchId;
  }
}

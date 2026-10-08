import { Inject, Injectable, Logger } from '@nestjs/common';
import { createHash, randomBytes, timingSafeEqual } from 'crypto';
import { PrismaService } from '../../common/prisma/prisma.service';
import { SYNC_CONFIG } from './sync.config';
import type { SyncConfig } from './sync.config';
import { detached } from '../../common/detached';

export interface ResolvedBranch {
  branchId: string | null;
  /** How the caller proved itself — useful in logs, never shown to the caller. */
  via: 'token' | 'shared-secret';
}

/**
 * Decides which branch a presenting node is, from the credential it presents.
 *
 * The branch comes from the token, never from the client's handshake. That is
 * the whole point: a cafe holding a valid credential can still only ever be the
 * branch that credential was issued for, so one compromised till cannot read
 * another cafe's orders by asking nicely.
 *
 * Tokens are stored as a sha256 hash. Their plaintext exists once, when minted,
 * and is never recoverable — a dump of this table does not hand anyone the
 * estate's credentials.
 */
@Injectable()
export class SyncTokensService {
  private readonly log = new Logger(SyncTokensService.name);
  /** Remembered so an empty table is not re-queried on every handshake. */
  private tableHasRows: boolean | null = null;

  constructor(
    private readonly prisma: PrismaService,
    @Inject(SYNC_CONFIG) private readonly cfg: SyncConfig,
  ) {}

  static hash(token: string): string {
    return createHash('sha256').update(token, 'utf8').digest('hex');
  }

  /** 32 bytes of entropy, url-safe; long enough that guessing is not a concern. */
  static generate(): string {
    return randomBytes(32).toString('base64url');
  }

  /**
   * Returns the branch this token speaks for, or null if it is not accepted.
   *
   * While no per-branch token has been issued the shared secret still works, so
   * an existing deployment keeps syncing across the upgrade. The moment the
   * first real token exists the shared secret stops being accepted — otherwise
   * issuing tokens would add a lock while leaving the door open.
   */
  async resolve(token: string | undefined): Promise<ResolvedBranch | null> {
    if (!token) return null;

    const rows = await this.prisma.$queryRawUnsafe<{ id: string; branch_id: string }[]>(
      `SELECT id, branch_id FROM sync_branch_tokens
        WHERE token_hash = $1 AND revoked_at IS NULL
        LIMIT 1`,
      SyncTokensService.hash(token),
    );

    if (rows.length) {
      // Best-effort: a failed timestamp update must not refuse a valid token.
      detached(
        this.log,
        'token last-seen',
        this.prisma.$executeRawUnsafe(
          `UPDATE sync_branch_tokens SET last_seen_at = now() WHERE id = $1::uuid`,
          rows[0].id,
        ),
      );
      return { branchId: rows[0].branch_id, via: 'token' };
    }

    if (await this.anyTokensIssued()) {
      // Per-branch tokens are in use; the shared secret is no longer a key.
      return null;
    }

    const shared = this.cfg.branchToken;
    if (shared && SyncTokensService.constantTimeEquals(token, shared)) {
      return { branchId: null, via: 'shared-secret' };
    }
    return null;
  }

  private async anyTokensIssued(): Promise<boolean> {
    if (this.tableHasRows) return true;
    const [{ n }] = await this.prisma.$queryRawUnsafe<{ n: bigint }[]>(
      `SELECT count(*)::bigint AS n FROM sync_branch_tokens WHERE revoked_at IS NULL`,
    );
    this.tableHasRows = Number(n) > 0;
    return this.tableHasRows;
  }

  /** Mints a token for a branch and returns the plaintext — the only time it exists. */
  async issue(branchId: string, label?: string): Promise<string> {
    const token = SyncTokensService.generate();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO sync_branch_tokens (branch_id, token_hash, label) VALUES ($1::uuid, $2, $3)`,
      branchId,
      SyncTokensService.hash(token),
      label ?? null,
    );
    this.tableHasRows = true;
    this.log.log(`issued sync token for branch ${branchId}${label ? ` (${label})` : ''}`);
    return token;
  }

  async revoke(tokenId: string): Promise<boolean> {
    const n = await this.prisma.$executeRawUnsafe(
      `UPDATE sync_branch_tokens SET revoked_at = now() WHERE id = $1::uuid AND revoked_at IS NULL`,
      tokenId,
    );
    return n > 0;
  }

  /** Comparison that does not leak the answer through how long it took. */
  private static constantTimeEquals(a: string, b: string): boolean {
    const ab = Buffer.from(a);
    const bb = Buffer.from(b);
    if (ab.length !== bb.length) return false;
    return timingSafeEqual(ab, bb);
  }
}

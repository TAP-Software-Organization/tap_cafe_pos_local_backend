import {
  BadGatewayException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  PreconditionFailedException,
  UnauthorizedException,
} from '@nestjs/common';
import { SyncClientService } from './sync-client.service';
import { SyncEngineService } from './sync-engine.service';
import { ImageMirrorService } from './image-mirror.service';
import { SYNC_CONFIG } from './sync.config';
import type { SyncConfig } from './sync.config';

export interface ProvisionRequest {
  username: string;
  password: string;
  branchId?: string;
}

/// Long enough for a slow link, short enough not to hold the answer to a
/// refused bind on a server that has stopped responding.
const TOKEN_CHECK_TIMEOUT_MS = 10_000;

/// Passwords one box may try against the owner's account. Counted for the whole
/// box, not per address: on the cafe wifi a new address costs nothing. Binding
/// is a once-in-the-life-of-a-box job, so an owner who needs more than five
/// tries in a quarter of an hour can wait; someone guessing gets under 500 a
/// day. Held in memory, so a restart clears it.
const BIND_ATTEMPTS = 5;
const BIND_WINDOW_MS = 15 * 60 * 1000;

/**
 * Binds this local box to a branch from the frontend. The owner signs in with
 * their remote username + password; we ask the remote to authenticate them and
 * hand back that branch's sync credential, then wipe the box and pull the new
 * branch from zero — no env editing, no restart.
 */
@Injectable()
export class ProvisioningService {
  private readonly log = new Logger(ProvisioningService.name);
  private bindAttempts: number[] = [];

  constructor(
    private readonly client: SyncClientService,
    private readonly engine: SyncEngineService,
    private readonly images: ImageMirrorService,
    @Inject(SYNC_CONFIG) private readonly cfg: SyncConfig,
  ) {}

  async provision(req: ProvisionRequest) {
    if (!this.cfg.remoteUrl) {
      throw new BadGatewayException('REMOTE_SYNC_URL is not configured on this box');
    }
    this.countBindAttempt();
    const url = `${this.cfg.remoteUrl}/auth/branch/provision`;
    let res: Response;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone: req.username, password: req.password, branchId: req.branchId }),
      });
    } catch (e: any) {
      this.forgiveBindAttempt();
      throw new BadGatewayException(`Could not reach the server: ${e?.message ?? e}`);
    }
    // Only a password the server turned down was a guess. Anything else tried
    // nothing, and a bad link must not use up the owner's attempts.
    if (res.status !== 401) this.forgiveBindAttempt();

    const body: any = await res.json().catch(() => ({}));
    // A refusal here is about the person, not this box: the route answers for
    // the password and never sees the token this box syncs with. So it decides
    // nothing on its own, and the token is what gets asked.
    if (!res.ok) await this.suspendIfTokenRefused();
    if (res.status === 401) throw new UnauthorizedException(body?.message ?? 'Invalid username or password');
    if (!res.ok) throw new BadGatewayException(body?.message ?? `Provisioning failed (${res.status})`);

    // The account runs more than one branch and didn't say which — let the app ask.
    if (Array.isArray(body?.choices)) {
      return { needsBranch: true as const, branches: body.choices };
    }
    if (!body?.branchId || !body?.syncToken) {
      throw new BadGatewayException('Server did not return a branch credential');
    }

    // Refuse before touching anything if this box can't actually load a
    // snapshot: applySnapshot needs `session_replication_role = replica`, a
    // superuser-level privilege. Checking here means a missing grant is a clean
    // "nothing was wiped, fix this" instead of wiping the box and only then
    // failing — which used to leave it empty yet marked provisioned.
    if (!(await this.engine.canReplicate())) {
      throw new PreconditionFailedException(
        "This box's database role cannot load a provisioning snapshot: it lacks permission to set " +
          'session_replication_role. Run once as a database superuser, then retry:  ' +
          'GRANT SET ON PARAMETER session_replication_role TO <db_role>;  ' +
          '(PostgreSQL 15+; on older versions the role must be a superuser.) Nothing was wiped.',
      );
    }

    // Fetch the new branch's snapshot BEFORE wiping. A network or server error
    // here must not leave the box empty-but-"provisioned"; held in memory, the
    // snapshot is only applied once the box has been reset.
    const snap = await this.fetchSnapshot(body.syncToken);

    this.log.warn(`provisioning box for branch ${body.branchName} (${body.branchId}) — wiping local data`);
    await this.client.stop();
    await this.engine.resetForProvision();
    await this.images.clearLocal(); // drop the previous branch's photos

    // Bootstrap from a consistent snapshot of the branch's current state rather
    // than replaying the whole remote change-log — instant, no orphan/FK jams,
    // and only this branch's data. Falls back to a from-zero pull if the remote
    // is too old to offer a snapshot.
    if (snap) {
      const n = await this.engine.applySnapshot(snap);
      this.log.warn(`provisioning: applied snapshot (${n} rows) for branch ${body.branchName}`);
    } else {
      this.log.warn('provisioning: no snapshot available — falling back to full pull from zero');
    }

    // Mark the box provisioned only now that its data is actually in place, so a
    // failed load above leaves /setup/status honest (not provisioned) rather
    // than pointing at a branch with an empty database.
    this.client.applyProvisionedConfig({
      branchId: body.branchId,
      branchToken: body.syncToken,
      branchName: body.branchName,
      mediaUrl: body.mediaUrl,
    });

    await this.client.start(); // live sync from the snapshot cursor (or zero)

    return {
      needsBranch: false as const,
      branchId: body.branchId,
      branchName: body.branchName,
      tenantName: body.tenantName ?? null,
    };
  }

  /** Counted before the password leaves the box, so requests sent side by side
   *  cannot all slip past the limit while the first is still in flight. */
  private countBindAttempt(): void {
    const now = Date.now();
    this.bindAttempts = this.bindAttempts.filter((at) => now - at < BIND_WINDOW_MS);
    if (this.bindAttempts.length >= BIND_ATTEMPTS) {
      // In Russian because the app shows it as it stands, under its own title.
      throw new HttpException(
        'Слишком много попыток привязки. Подождите 15 минут и попробуйте снова.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    this.bindAttempts.push(now);
  }

  private forgiveBindAttempt(): void {
    this.bindAttempts.pop();
  }

  /**
   * Is the binding this box holds still in force? Asked after a refused bind,
   * and the only thing that can suspend sync from here.
   *
   * It stops the box only when the server turns down the box's own token:
   * 401 once it is revoked, 410 once another box has taken the branch. A
   * mistyped password, a server having a bad minute or a link that drops
   * mid-question all leave a working till syncing, because none of them says
   * anything about the binding.
   *
   * `/sync/rows` is the read every box already makes, and looking up one row
   * has no effect on the server. Anything else it answers, 404 included,
   * means the token got through.
   */
  private async suspendIfTokenRefused(): Promise<void> {
    if (!this.cfg.branchToken) return;
    const query = `table=branches&id=${encodeURIComponent(this.cfg.branchId ?? '')}`;
    try {
      const res = await fetch(`${this.cfg.remoteUrl}/sync/rows?${query}`, {
        headers: { Authorization: `Bearer ${this.cfg.branchToken}` },
        signal: AbortSignal.timeout(TOKEN_CHECK_TIMEOUT_MS),
      });
      if (res.status !== 401 && res.status !== 410) return;
      const body: any = await res.json().catch(() => ({}));
      await this.client.suspendAfterRefusedBinding(
        body?.message ? `${res.status}: ${body.message}` : `HTTP ${res.status}`,
      );
    } catch (e: any) {
      this.log.warn(`could not check this box's sync token: ${e?.message ?? e}`);
    }
  }

  /** Pull the branch snapshot from the remote sync surface. Returns null if the
   *  endpoint is absent (older remote) so provisioning can fall back. */
  private async fetchSnapshot(
    branchToken: string,
  ): Promise<{ cursor: string; tables: { name: string; rows: unknown[] }[] } | null> {
    try {
      const res = await fetch(`${this.cfg.remoteUrl}/sync/snapshot`, {
        headers: {
          Authorization: `Bearer ${branchToken}`,
          // A snapshot this database can load: no columns it hasn't migrated to.
          ...(this.cfg.schema ? { 'x-sync-schema': this.cfg.schema } : {}),
        },
      });
      if (res.status === 404) return null; // remote predates snapshot support
      if (!res.ok) {
        this.log.warn(`snapshot fetch failed (${res.status}) — will pull from zero`);
        return null;
      }
      return (await res.json()) as { cursor: string; tables: { name: string; rows: unknown[] }[] };
    } catch (e: any) {
      this.log.warn(`snapshot fetch error: ${e?.message ?? e} — will pull from zero`);
      return null;
    }
  }

  async status() {
    const provisioned = this.client.readProvisioned();
    const sync = await this.engine.getStatus().catch(() => null);
    return {
      provisioned: !!provisioned?.branchId,
      branchId: provisioned?.branchId ?? this.cfg.branchId ?? null,
      branchName: provisioned?.branchName ?? null,
      // Set when the server refused a binding and this box stopped syncing
      // until it is bound again. The app shows it rather than leaving someone
      // to wonder why a till that looks provisioned is not talking to anyone.
      suspended: provisioned?.suspended ?? null,
      sync,
    };
  }
}

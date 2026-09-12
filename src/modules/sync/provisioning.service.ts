import { BadGatewayException, Inject, Injectable, Logger, UnauthorizedException } from '@nestjs/common';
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

/**
 * Binds this local box to a branch from the frontend. The owner signs in with
 * their remote username + password; we ask the remote to authenticate them and
 * hand back that branch's sync credential, then wipe the box and pull the new
 * branch from zero — no env editing, no restart.
 */
@Injectable()
export class ProvisioningService {
  private readonly log = new Logger(ProvisioningService.name);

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
    const url = `${this.cfg.remoteUrl}/auth/branch/provision`;
    let res: Response;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone: req.username, password: req.password, branchId: req.branchId }),
      });
    } catch (e: any) {
      throw new BadGatewayException(`Could not reach the server: ${e?.message ?? e}`);
    }

    const body: any = await res.json().catch(() => ({}));
    if (res.status === 401) throw new UnauthorizedException(body?.message ?? 'Invalid username or password');
    if (!res.ok) throw new BadGatewayException(body?.message ?? `Provisioning failed (${res.status})`);

    // The account runs more than one branch and didn't say which — let the app ask.
    if (Array.isArray(body?.choices)) {
      return { needsBranch: true as const, branches: body.choices };
    }
    if (!body?.branchId || !body?.syncToken) {
      throw new BadGatewayException('Server did not return a branch credential');
    }

    this.log.warn(`provisioning box for branch ${body.branchName} (${body.branchId}) — wiping local data`);
    await this.client.stop();
    await this.engine.resetForProvision();
    await this.images.clearLocal(); // drop the previous branch's photos
    this.client.applyProvisionedConfig({
      branchId: body.branchId,
      branchToken: body.syncToken,
      branchName: body.branchName,
      mediaUrl: body.mediaUrl,
    });

    // Bootstrap from a consistent snapshot of the branch's current state rather
    // than replaying the whole remote change-log — instant, no orphan/FK jams,
    // and only this branch's data. Falls back to a from-zero pull if the remote
    // is too old to offer a snapshot.
    const snap = await this.fetchSnapshot(body.syncToken);
    if (snap) {
      const n = await this.engine.applySnapshot(snap);
      this.log.warn(`provisioning: applied snapshot (${n} rows) for branch ${body.branchName}`);
    } else {
      this.log.warn('provisioning: no snapshot available — falling back to full pull from zero');
    }

    await this.client.start(); // live sync from the snapshot cursor (or zero)

    return {
      needsBranch: false as const,
      branchId: body.branchId,
      branchName: body.branchName,
      tenantName: body.tenantName ?? null,
    };
  }

  /** Pull the branch snapshot from the remote sync surface. Returns null if the
   *  endpoint is absent (older remote) so provisioning can fall back. */
  private async fetchSnapshot(
    branchToken: string,
  ): Promise<{ cursor: string; tables: { name: string; rows: unknown[] }[] } | null> {
    try {
      const res = await fetch(`${this.cfg.remoteUrl}/sync/snapshot`, {
        headers: { Authorization: `Bearer ${branchToken}` },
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
      sync,
    };
  }
}

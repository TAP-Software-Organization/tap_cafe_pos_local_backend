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
    await this.client.start(); // bootstrap + pull the new branch from zero

    return {
      needsBranch: false as const,
      branchId: body.branchId,
      branchName: body.branchName,
      tenantName: body.tenantName ?? null,
    };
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

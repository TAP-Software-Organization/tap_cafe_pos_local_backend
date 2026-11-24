import {
  BadGatewayException,
  ConflictException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
  PreconditionFailedException,
  UnauthorizedException,
} from '@nestjs/common';
import { detached } from '../../common/detached';
import { PrismaService } from '../../common/prisma/prisma.service';
import { boxHasNothingToProtect } from './bound-box.guard';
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
/// Asking the server about the owner. A hung call must not hold the one bind
/// that can run at a time.
const OWNER_CHECK_TIMEOUT_MS = 30_000;
/// A whole branch over a cafe's link. Past the three minutes the till waits,
/// because the box carries on without it. Generous, because giving up is dear:
/// every retry has the server replace the token again.
const SNAPSHOT_TIMEOUT_MS = 15 * 60 * 1000;
/// How often a stopped box asks again when it got no answer at start-up. Boxes
/// boot with the link down, and nobody is coming to reboot them.
const SUSPENSION_RECHECK_MS = 5 * 60 * 1000;

/// What the server says about the token, read strictly, because one of these
/// stops a box for good. `alive` means the request got past the token check.
/// `unknown` is everything that does not say either way.
type TokenAnswer = { state: 'alive' | 'unknown' } | { state: 'refused'; reason: string };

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
export class ProvisioningService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly log = new Logger(ProvisioningService.name);
  private bindAttempts: number[] = [];
  /// One thing at a time may decide what this box is bound to. See provision().
  private binding = false;
  private recheckTimer?: NodeJS.Timeout;

  constructor(
    private readonly client: SyncClientService,
    private readonly engine: SyncEngineService,
    private readonly images: ImageMirrorService,
    private readonly prisma: PrismaService,
    @Inject(SYNC_CONFIG) private readonly cfg: SyncConfig,
  ) {}

  /**
   * A box left stopped by an older build gets looked at again. v1.0.0 stopped a
   * box on any refused password and a retyped password undid it; that retype
   * now meets a guard, so a box stopped that way would never come back. If the
   * server still accepts its token, nothing was ever wrong with the binding.
   *
   * Not awaited: Nest waits for this before the box listens, and a till must
   * not wait on the internet to take orders.
   */
  onApplicationBootstrap(): void {
    if (this.cfg.role !== 'client' || !this.cfg.enabled) return;
    detached(this.log, 'suspension recheck', this.recheckSuspension());
  }

  onModuleDestroy(): void {
    clearTimeout(this.recheckTimer);
  }

  /** Asks again until it has an answer it acted on. A failure on the way counts
   *  as no answer, so a full disk or a failed start cannot end the retries. */
  private async recheckSuspension(): Promise<void> {
    let settled = false;
    try {
      if (!this.client.suspendedReason() || !this.cfg.remoteUrl || !this.cfg.branchToken) {
        settled = true;
      } else if (!this.binding) {
        settled = await this.settleSuspension();
      }
    } catch (e: any) {
      this.log.error(`could not bring this box back yet: ${e?.message ?? e}`);
    } finally {
      if (!settled) {
        this.recheckTimer = setTimeout(
          () => detached(this.log, 'suspension recheck', this.recheckSuspension()),
          SUSPENSION_RECHECK_MS,
        );
        this.recheckTimer.unref();
      }
    }
  }

  /** Returns false when the server gave no clear answer. Holds the bind lock,
   *  because restarting sync under a bind in progress would sync into a wipe. */
  private async settleSuspension(): Promise<boolean> {
    this.binding = true;
    try {
      const answer = await this.askAboutToken();
      if (answer.state === 'unknown') return false;
      if (answer.state === 'refused') {
        this.log.error(`this box stays stopped, the server refused its token (${answer.reason})`);
        return true;
      }
      this.log.warn('the server still accepts this box\'s token — syncing again');
      await this.resumeSync();
      return true;
    } finally {
      this.binding = false;
    }
  }

  /** The flag on disk stays true to what the box is doing: it goes only once
   *  sync is running, and if it cannot go, sync stops again for the next try. */
  private async resumeSync(): Promise<void> {
    try {
      const started = await this.client.start({ evenIfSuspended: true });
      if (started !== 'started') throw new Error(`sync did not start (${started})`);
      this.client.liftSuspension();
    } catch (e) {
      await this.client.stop();
      throw e;
    }
  }

  /**
   * One at a time. A bind takes minutes and ends by writing a token, so a
   * second one running alongside it can do real damage: a stray wrong password
   * checks the token this bind has just replaced, gets 410 and stops the new
   * binding; and when the till gives up and the owner retries, the server
   * issues a second token and the first can reach the disk last. Refused ahead
   * of the attempt count, because it tried no password.
   */
  async provision(req: ProvisionRequest) {
    if (this.binding) {
      // In Russian because the app shows it as it stands, under its own title.
      throw new ConflictException('Касса уже привязывается. Подождите пару минут и обновите экран.');
    }
    this.binding = true;
    const progress = { tokenIssued: false };
    try {
      return await this.bind(req, progress);
    } catch (e) {
      if (progress.tokenIssued) await this.checkTokenAfterFailedBind();
      throw e;
    } finally {
      this.binding = false;
    }
  }

  /**
   * A bind that failed after the server issued a token may have cost this box
   * its binding: the server has already replaced the old token, so the till
   * goes on selling while sync gets 410 and nothing says so. If nobody retries,
   * that is how it stays.
   *
   * What failed is usually the link, and then this check fails too, so no
   * answer means ask again later. Never throws: the person at the till needs
   * the error that stopped the bind, not this one.
   */
  private async checkTokenAfterFailedBind(): Promise<void> {
    if (!this.cfg.branchToken || this.client.suspendedReason()) return;
    let answered = false;
    try {
      answered = (await this.suspendIfTokenRefused()) !== 'unknown';
    } catch (e: any) {
      this.log.error(`could not record the token check: ${e?.message ?? e}`);
    }
    if (!answered) this.scheduleTokenCheck();
  }

  private scheduleTokenCheck(): void {
    clearTimeout(this.recheckTimer);
    this.recheckTimer = setTimeout(
      () => detached(this.log, 'token check after failed bind', this.retryTokenCheck()),
      SUSPENSION_RECHECK_MS,
    );
    this.recheckTimer.unref();
  }

  /** Holds the bind lock: under a running bind the old token gets 410 for no
   *  reason of its own, and that must not stop the binding being written. */
  private async retryTokenCheck(): Promise<void> {
    if (this.binding) return this.scheduleTokenCheck();
    this.binding = true;
    try {
      await this.checkTokenAfterFailedBind();
    } finally {
      this.binding = false;
    }
  }

  private async bind(req: ProvisionRequest, progress: { tokenIssued: boolean }) {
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
        signal: AbortSignal.timeout(OWNER_CHECK_TIMEOUT_MS),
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
    progress.tokenIssued = true;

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
    // than replaying the whole remote change-log: instant, no orphan/FK jams,
    // and only this branch's data.
    const n = await this.engine.applySnapshot(snap);
    this.log.warn(`provisioning: applied snapshot (${n} rows) for branch ${body.branchName}`);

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
    // Not Date.now(): box clocks have been hours off, and a clock put right
    // must not hand out a fresh set of attempts.
    const now = performance.now();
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

  /** After a refused bind: stop only if the server refuses this box's own token. */
  private async suspendIfTokenRefused(): Promise<TokenAnswer['state']> {
    const answer = await this.askAboutToken();
    if (answer.state === 'refused') await this.client.suspendAfterRefusedBinding(answer.reason);
    return answer.state;
  }

  /**
   * Is the binding this box holds still in force? This is what can stop a box
   * for good, and the only thing that can lift that.
   *
   * A 401 is asked twice, because a single one proves little: a proxy or a
   * half-deployed gateway can give one, and there is nobody on site to undo it.
   */
  private async askAboutToken(): Promise<TokenAnswer> {
    if (!this.cfg.branchToken) return { state: 'unknown' };
    const first = await this.tokenCheck();
    if (first.state !== 'refused' || !first.reason.startsWith('401')) return first;
    return this.tokenCheck();
  }

  /**
   * One `/sync/rows` lookup, a read boxes already make: one row, ignored here,
   * and no cursor moved.
   *
   * Only the gateway's own words count, in both directions: `invalid sync token`
   * on a 401 and `REPLACED` on a 410 stop a box, and the route's own answers are
   * what prove the token got through. A proxy's 404 page must not lift a real
   * stop and leave a box quietly dead. Redirects are not followed, because `fetch`
   * drops the Authorization header when one crosses to another host, and the
   * real gateway would then answer a healthy token with exactly that 401. The
   * sync domain is being moved, so this is not hypothetical.
   */
  private async tokenCheck(): Promise<TokenAnswer> {
    const query = `table=branches&id=${encodeURIComponent(this.cfg.branchId ?? '')}`;
    try {
      const res = await fetch(`${this.cfg.remoteUrl}/sync/rows?${query}`, {
        headers: { Authorization: `Bearer ${this.cfg.branchToken}` },
        redirect: 'manual',
        signal: AbortSignal.timeout(TOKEN_CHECK_TIMEOUT_MS),
      });
      const body: any = await res.json().catch(() => ({}));
      const alive =
        (res.status === 200 && body?.entry !== undefined) ||
        (res.status === 404 && body?.message === 'no such row') ||
        (res.status === 400 && body?.message === 'table and id (or pk) are required');
      if (alive) return { state: 'alive' };
      const refused =
        (res.status === 401 && body?.message === 'invalid sync token') ||
        (res.status === 410 && body?.code === 'REPLACED');
      return refused ? { state: 'refused', reason: `${res.status}: ${body.message}` } : { state: 'unknown' };
    } catch (e: any) {
      this.log.warn(`could not check this box's sync token: ${e?.message ?? e}`);
      return { state: 'unknown' };
    }
  }

  /**
   * Pull the branch snapshot from the remote sync surface, ahead of the wipe.
   * Anything but a snapshot throws, because going on would wipe a working box.
   * There is no fallback for a 404: the gateway has served this route since
   * September and never answers it with one, so a 404 can only be something in
   * the way, and the cloud is never older than a box.
   */
  private async fetchSnapshot(
    branchToken: string,
  ): Promise<{ cursor: string; tables: { name: string; rows: unknown[] }[] }> {
    try {
      const res = await fetch(`${this.cfg.remoteUrl}/sync/snapshot`, {
        headers: {
          Authorization: `Bearer ${branchToken}`,
          // A snapshot this database can load: no columns it hasn't migrated to.
          ...(this.cfg.schema ? { 'x-sync-schema': this.cfg.schema } : {}),
        },
        signal: AbortSignal.timeout(SNAPSHOT_TIMEOUT_MS),
      });
      if (res.ok) {
        const snap = (await res.json()) as { cursor: string; tables: { name: string; rows: unknown[] }[] };
        if (Array.isArray(snap?.tables)) return snap;
      }
      this.log.warn(`snapshot fetch failed (${res.status}) — nothing wiped`);
    } catch (e: any) {
      this.log.warn(`snapshot fetch error: ${e?.message ?? e} — nothing wiped`);
    }
    // In Russian because the app shows it as it stands, under its own title.
    throw new BadGatewayException('Не удалось скачать данные филиала. На кассе ничего не стёрто, попробуйте ещё раз.');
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
      // Whether binding this box now needs a signed-in manager, or whether the
      // owner's cloud password alone will do.
      //
      // The app asks because it has two places to offer the handover from, and
      // only one of them holds a token: the button under the login sends none,
      // so on a working box it was refused every single time. It now asks here
      // first and offers the button only where it would be taken, which is the
      // same answer BoundBoxGuard gives the request itself.
      handoverNeedsManager: !(await boxHasNothingToProtect(this.client, this.prisma)),
      sync,
    };
  }
}

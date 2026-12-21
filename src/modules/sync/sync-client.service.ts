import { MachineProbe } from './machine-report';
import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';
import { SyncEngineService } from './sync-engine.service';
import { SyncNotifyService } from './sync-notify.service';
import { ImageMirrorService } from './image-mirror.service';
import { HttpSyncTransport } from './sync-http.transport';
import { SocketSyncTransport } from './sync-socket.transport';
import { LICENCE_INBOX, SYNC_CONFIG } from './sync.config';
import type { LicenceInbox, SyncConfig } from './sync.config';
import type { SyncTransport } from './sync-transport';
import { fromWire, toWire } from './sync.types';
import type { OutboxEntry } from './sync.types';
import type { PullResponse, WireEntry } from './sync.types';
import { randomUUID } from 'crypto';

/// How often a healthy box says so. Two minutes is the other half of R7: the
/// server calls a box stuck after fifteen, so the report has to be several
/// times finer than the judgement made from it.
const HEALTH_EVERY_MS = 2 * 60 * 1000;
/// And no more often than this, however many errors arrive at once.
const HEALTH_MIN_GAP_MS = 10 * 1000;
/// How often a box that is online asks for a fresher licence. The licence runs
/// for 30 days, so missing a few of these costs nothing.
const LICENCE_EVERY_MS = 60 * 60 * 1000;
/// A flapping socket reconnects every few seconds, and none of that is news.
const LICENCE_MIN_GAP_MS = 5 * 60 * 1000;
import { detached } from '../../common/detached';
import { writeFileAtomic } from '../../common/write-file-atomic';

/**
 * The outbound sync client that runs on the local backend. It dials out to the
 * remote (the cafe box is behind NAT, remote can't reach in) and keeps
 * replication alive for as long as the process lives:
 *
 *   - upstream: drains the local outbox the moment the database says there is
 *     something to send, and just keeps the durable queue when offline.
 *   - downstream: over the socket the remote pushes changes as they happen;
 *     over HTTP the client long-polls. Either way they arrive automatically.
 *
 * Nothing here knows how bytes travel — that is {@link SyncTransport} — and
 * nothing here decides who wins a conflict, which is the engine's job. This
 * class only sequences the two.
 */
@Injectable()
export class SyncClientService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger(SyncClientService.name);
  private stopped = false;
  private pushWake?: () => void;
  private transport?: SyncTransport;
  /** Serialises applies so a socket burst cannot interleave with a catch-up. */
  private applying: Promise<void> = Promise.resolve();

  constructor(
    private readonly engine: SyncEngineService,
    private readonly notify: SyncNotifyService,
    private readonly images: ImageMirrorService,
    @Inject(SYNC_CONFIG) private readonly cfg: SyncConfig,
    @Optional() @Inject(LICENCE_INBOX) private readonly licence?: LicenceInbox,
  ) {}

  async onModuleInit() {
    // A box provisioned through the app keeps its branch + token on disk; that
    // overrides whatever env shipped with the build.
    //
    // Only a box, though. The file is a *client's* provisioning record — one
    // cafe's branch id, sync token, remote URL and media host. A node running
    // as the server that found such a file in its working directory would take
    // all four as its own, and serve the estate while believing it was a till.
    // Its own env is the only thing that should speak for it.
    if (this.cfg.role === 'client') this.tightenConfigFile();
    if (this.cfg.role === 'client') this.loadPersistedConfig();
    if (this.cfg.role === 'client') await this.settleNodeIdentity();

    // Known before anything talks to the remote — provisioning's snapshot too.
    this.cfg.schema = await this.engine.latestMigration();

    // Warn loudly at boot if this box can't load a snapshot, so the missing
    // grant is seen before someone tries to (re)provision rather than after the
    // box has already been wiped.
    if (this.cfg.role === 'client' && this.cfg.enabled && !(await this.engine.canReplicate())) {
      this.log.error(
        'sync: this DB role cannot set session_replication_role — provisioning a branch will fail. ' +
          'Fix once as a superuser: GRANT SET ON PARAMETER session_replication_role TO <db_role>;',
      );
    }

    if (this.cfg.role === 'client' && this.cfg.enabled) {
      // Drain the instant a local write lands. Set up once — the LISTEN session
      // outlives branch switches, so it must not be re-registered on restart.
      await this.notify.start(this.cfg.databaseUrl).catch(() => false);
      this.notify.on((node) => {
        if (node === this.cfg.selfNode) this.kick();
      });
    }

    await this.start();
  }

  /**
   * (Re)start the push/pull loops for the current config. Safe to call again
   * after {@link stop} — provisioning switches branch mid-process by resetting
   * the database, pointing the config at the new branch, and calling this.
   */
  async start(
    opts: { evenIfSuspended?: boolean } = {},
  ): Promise<'started' | 'disabled' | 'suspended' | 'unconfigured'> {
    if (this.cfg.role !== 'client' || !this.cfg.enabled) {
      this.log.log(`sync client disabled (role=${this.cfg.role}, enabled=${this.cfg.enabled})`);
      return 'disabled';
    }
    // Here rather than at the one call site in onModuleInit: restart() comes
    // through this too, and a gate that only covers the first way in is not a
    // gate. A successful binding clears the flag before restarting, so the
    // box resumes the moment it is properly bound. `evenIfSuspended` is for the
    // one caller that has just heard the server accept this token, and lifts
    // the flag only once this has worked.
    const suspended = opts.evenIfSuspended ? null : this.suspendedReason();
    if (suspended) {
      this.log.error(
        `sync client not started — this box was told to stop until it is bound again (${suspended}). ` +
          'Provision it to resume.',
      );
      return 'suspended';
    }
    if (!this.cfg.remoteUrl || !this.cfg.branchToken) {
      this.log.warn('sync client not started: REMOTE_SYNC_URL / BRANCH_SYNC_TOKEN not set');
      return 'unconfigured';
    }
    this.stopped = false;

    // Initial full sync of any pre-existing rows, then run forever.
    await this.engine.bootstrap().catch((e) => this.log.error(`bootstrap: ${e.message}`));
    // Tell the remote how far this database is migrated, so it never sends a
    // column we don't have (which would stop apply with 42703).
    this.cfg.schema ??= await this.engine.latestMigration();

    this.transport = this.cfg.transport === 'http'
      ? new HttpSyncTransport(this.cfg)
      : new SocketSyncTransport(this.cfg);

    this.transport.onChanges((res) => this.enqueueApply(res));
    this.transport.onCommand?.(() => this.nudgeCommands());
    this.transport.onReconnect(() => {
      this.kick();
      this.nudgeCommands();
      detached(this.log, 'reconnect catch-up', this.catchUp());
      // A row that would not land may be landable now: the peer it needed may
      // be reachable again, which is often why it failed in the first place.
      detached(this.log, 'reconnect parked retry', this.engine.retryParked());
      // repair any downloads missed while offline
      detached(this.log, 'reconnect image reconcile', this.images.reconcile());
      // and any uploads missed while offline
      detached(this.log, 'reconnect image upload reconcile', this.images.reconcileUpstream());
      if (performance.now() - this.licenceAskedAt >= LICENCE_MIN_GAP_MS) {
        detached(this.log, 'licence fetch', this.fetchLicence());
      }
    });

    // The engine stays transport-agnostic; this is the one thing it cannot do
    // on its own. Against a peer with no such endpoint the fetch fails and the
    // row parks, which is exactly what would have happened anyway.
    this.engine.setRowFetcher((table, id) => this.fetchRow(table, id));

    await this.transport.start();
    this.log.log(
      `sync client → ${this.cfg.remoteUrl} via ${this.transport.name} (node=${this.cfg.selfNode}, branch=${this.cfg.branchId})`,
    );

    this.nudgeCommands();
    detached(this.log, 'push loop', this.pushLoop());
    detached(this.log, 'pull loop', this.pullLoop());

    // Catch up any image files this branch is missing, so photos render offline,
    // and push up any locally-authored photo the remote is still missing.
    detached(this.log, 'image reconcile', this.images.reconcile());
    detached(this.log, 'image upload reconcile', this.images.reconcileUpstream());

    // The heartbeat the server's health view is built on. unref'd: it is not a
    // reason to keep the process alive.
    clearInterval(this.healthTimer);
    this.healthTimer = setInterval(() => {
      this.lastHealthAt = Date.now();
      detached(this.log, 'health report', this.reportHealth());
    }, HEALTH_EVERY_MS);
    this.healthTimer.unref();
    // One straight away, so a box that has just come up is visible without a
    // two-minute wait — which is exactly when someone is watching.
    this.reportHealthSoon();

    // Nothing above waits for this and nothing depends on it: a licence is not
    // part of replication, and the cloud not having one is the ordinary case.
    clearInterval(this.licenceTimer);
    this.licenceTimer = setInterval(
      () => detached(this.log, 'licence fetch', this.fetchLicence()),
      LICENCE_EVERY_MS,
    );
    this.licenceTimer.unref();
    detached(this.log, 'licence fetch', this.fetchLicence());

    return 'started';
  }

  /** Halt the loops and drop the transport. Leaves the DB LISTEN in place. */
  async stop() {
    this.stopped = true;
    clearInterval(this.healthTimer);
    this.healthTimer = undefined;
    this.machine.stop();
    clearInterval(this.licenceTimer);
    this.licenceTimer = undefined;
    this.pushWake?.();
    try {
      this.transport?.stop();
    } catch {}
    this.transport = undefined;
  }

  async restart() {
    await this.stop();
    await this.sleep(200);
    await this.start();
  }

  /**
   * The server has turned down the binding this box holds: its token was
   * revoked, or another box took the branch. Stop syncing until it is bound
   * again.
   *
   * It must not go on speaking for a branch that is no longer its own: on
   * 8 October a box in exactly this state, on a database that had been
   * re-seeded under it, pushed demo rows over a real cafe's tenant and branch
   * on the server.
   *
   * A refused password is not a reason to be here. {@link ProvisioningService}
   * checks the token first, because a guess at the owner's password says
   * nothing about the box.
   *
   * The token is kept, not deleted. It is the only record of which branch this
   * box was serving. The till itself keeps working; only the conversation with
   * the server is paused.
   *
   * Written down, because a suspension that a restart undoes is not a
   * suspension — the box would come back up pushing.
   */
  async suspendAfterRefusedBinding(reason: string): Promise<void> {
    const persisted = this.readProvisioned();
    if (persisted) this.writeConfig({ ...persisted, suspended: reason });
    this.log.error(
      `sync: binding was refused (${reason}) — this box has stopped syncing until it is bound again. ` +
        'Its branch and token are still on disk; provisioning successfully clears this.',
    );
    await this.stop();
  }

  /// Why this box is not syncing, when it has been told to stop until bound.
  suspendedReason(): string | null {
    const v = this.readProvisioned()?.suspended;
    return typeof v === 'string' && v.length > 0 ? v : null;
  }

  /** Persist a branch + token from provisioning and point the live config at
   *  it. Callers reset the database and call {@link restart} afterwards. */
  applyProvisionedConfig(c: {
    branchId: string;
    branchToken: string;
    branchName?: string;
    remoteUrl?: string;
    mediaUrl?: string;
  }) {
    // The node id names the box, not the branch: a till re-bound to another
    // restaurant is the same till, and the server tells boxes apart by this.
    // Carried over rather than regenerated, so re-binding does not make the
    // server treat it as a new box and re-send everything it already has.
    const nodeId = this.readProvisioned()?.nodeId ?? this.cfg.selfNode;
    // A new binding, even to the same cafe. Every token this box issues
    // carries it, so binding ends every session that was open: a tablet left
    // signed in is told to sign in again rather than carrying on as whoever
    // it used to be, against data that has just been replaced wholesale.
    const bindingId = randomUUID();
    // Written from `c`, not merged over what was there: a successful binding
    // is what lifts a suspension, and carrying the old fields forward would
    // carry that too.
    this.writeConfig({ ...c, nodeId, bindingId });
    this.cfg.branchId = c.branchId;
    this.cfg.branchToken = c.branchToken;
    if (c.remoteUrl) this.cfg.remoteUrl = c.remoteUrl.replace(/\/+$/, '');
    // The server tells us where its media lives — the media host is not the
    // sync host, so this cannot be derived from remoteUrl.
    if (c.mediaUrl) this.cfg.remoteMediaUrl = c.mediaUrl.replace(/\/+$/, '');
  }

  /** The persisted provisioning record (branch id/name), or null if the box
   *  has never been provisioned through the app. */
  readProvisioned(): {
    branchId?: string;
    branchName?: string;
    nodeId?: string;
    suspended?: string;
  } | null {
    try {
      return JSON.parse(fs.readFileSync(this.configPath(), 'utf8'));
    } catch {
      return null;
    }
  }

  /**
   * Does this box already speak for a branch, by either route: through the app,
   * or the older way with the branch in its environment?
   *
   * The file alone cannot answer. A box can hold one with nothing but its node
   * id, and an env-configured till has none at all.
   *
   * Garbage in the file reads as not bound. A power cut under an older build
   * could leave it empty or half written, and such a till cannot log anyone in
   * either, because it no longer knows its branch. Calling that bound would
   * leave it needing a token nobody can get, with only a shell to fix it; the
   * owner's password and the attempt limit are still in the way. A file the box
   * cannot read at all (EACCES, EIO) may be perfectly good, so that stays bound.
   */
  isBound(): boolean {
    if (this.cfg.branchId || this.cfg.branchToken) return true;
    try {
      const c = JSON.parse(fs.readFileSync(this.configPath(), 'utf8'));
      return !!(c?.branchId || c?.branchToken);
    } catch (e: any) {
      return e?.name !== 'SyntaxError' && e?.code !== 'ENOENT';
    }
  }

  /** The server has confirmed this box's token after all, so the stop is lifted.
   *  Only the flag goes: this can run on a binding written a moment ago. */
  liftSuspension(): void {
    const persisted = this.readProvisioned();
    if (!persisted?.suspended) return;
    const { suspended: _lifted, ...rest } = persisted;
    this.writeConfig(rest);
  }

  /// Replace the record whole or not at all. It holds the sync token, so only
  /// the box may read it.
  private writeConfig(contents: object): void {
    writeFileAtomic(this.configPath(), JSON.stringify(contents, null, 2), this.log);
  }

  /**
   * Decide what this box is called, once, and make it stick.
   *
   * Every box shipped so far answers to `local`. The server serves a box every
   * row of its branch except the ones that box wrote, so two boxes sharing one
   * name are indistinguishable to it — which is why a second Mado box never
   * received the first one's orders, and then jammed on a delivery whose order
   * it had never been sent.
   *
   * Order matters here. This runs before the client starts, so the name is
   * settled before a single row is captured or pushed; a box that renamed
   * itself mid-flight would leave rows signed by a name nobody will ask for.
   */
  private async settleNodeIdentity(): Promise<void> {
    const persisted = this.readProvisioned();
    // An operator who sets SYNC_NODE means it — two boxes run from one
    // machine for testing need to be told apart somehow.
    const explicit = process.env.SYNC_NODE?.trim();
    const nodeId = explicit || persisted?.nodeId || randomUUID();

    if (!explicit && persisted && !persisted.nodeId) {
      // An existing box meeting this for the first time. Write the name down
      // before using it, or a restart would invent another one and the server
      // would see a new box every time this one rebooted.
      this.writeConfig({ ...persisted, nodeId });
      this.log.warn(`sync: this box had no name of its own; it is now ${nodeId}`);
    }

    const previous = this.cfg.selfNode;
    this.cfg.selfNode = nodeId;
    await this.engine.adoptNodeIdentity(nodeId, previous);
  }

  /// Ask the peer for one row by its primary key, so a child whose parent this
  /// box was never sent can be made to land instead of parking forever.
  private async fetchRow(table: string, id: string): Promise<OutboxEntry | null> {
    const transport = this.transport;
    if (!transport?.fetchRow) return null;
    try {
      const wire = await transport.fetchRow(table, id, this.cfg.branchId);
      return wire ? fromWire(wire) : null;
    } catch (e: any) {
      // A peer that does not serve this yet is the normal case until the other
      // half of R3 ships. Say so, and let the row park as before.
      this.log.warn(`fetch ${table} ${id}: ${e?.message ?? e}`);
      return null;
    }
  }

  private configPath(): string {
    return process.env.SYNC_CONFIG_PATH || path.join(process.cwd(), 'sync-config.json');
  }

  /** Files written by older builds are readable by every user on the machine.
   *  A failure here is logged and nothing more: it must not keep a till down. */
  private tightenConfigFile(): void {
    try {
      fs.chmodSync(this.configPath(), 0o600);
    } catch (e: any) {
      if (e?.code !== 'ENOENT') this.log.warn(`could not restrict sync-config.json: ${e?.message ?? e}`);
    }
  }

  private loadPersistedConfig() {
    try {
      const c = JSON.parse(fs.readFileSync(this.configPath(), 'utf8'));
      if (c.branchId) this.cfg.branchId = c.branchId;
      if (c.branchToken) this.cfg.branchToken = c.branchToken;
      if (c.remoteUrl) this.cfg.remoteUrl = String(c.remoteUrl).replace(/\/+$/, '');
      if (c.mediaUrl) this.cfg.remoteMediaUrl = String(c.mediaUrl).replace(/\/+$/, '');
      this.log.log(`sync: using provisioned config (branch ${this.cfg.branchId})`);
    } catch {
      // No persisted config — fall back to whatever env provided.
    }
  }

  async onModuleDestroy() {
    await this.stop();
  }

  /** Nudge the push loop to drain right now. */
  kick() {
    this.pushWake?.();
  }

  // ---------------------------------------------------------------------
  // Upstream: drain local outbox → remote
  // ---------------------------------------------------------------------
  private async pushLoop() {
    while (!this.stopped) {
      try {
        const { drainedAll } = await this.pushOnce();
        if (!drainedAll) continue; // more pending → loop immediately
      } catch (err: any) {
        if (this.stopped) break;
        await this.patchOnline(false, `push: ${err?.message ?? err}`);
        await this.sleep(this.cfg.reconnectMs);
        continue;
      }
      // The wait is now a safety net rather than the mechanism: a local write
      // wakes this through the database notification long before it elapses.
      await this.waitForWork(this.cfg.pushIntervalMs);
    }
  }

  /**
   * Drain a batch upstream.
   *
   * Says both whether the queue is now empty and whether the peer was
   * actually spoken to, because they are not the same thing and the
   * difference is what "online" means. An idle box has nothing to send and
   * reaches no one; reading that as a healthy connection is how a box with no
   * link for an hour went on calling itself online.
   */
  private async pushOnce(): Promise<{ drainedAll: boolean; spoke: boolean }> {
    const batch = await this.engine.pendingBatch();
    if (batch.length === 0) return { drainedAll: true, spoke: false };
    if (!this.transport) return { drainedAll: true, spoke: false };

    const res = await this.transport.push(this.cfg.selfNode, batch.map(toWire));
    const ackId = BigInt(res.ackId);
    // Mark only through what the peer acknowledged; anything beyond is retried.
    const ackedEntries = batch.filter((e) => e.id <= ackId);
    const acked = ackedEntries.map((e) => e.id);
    await this.engine.markSynced(acked);
    // Upload the files for any image rows we just pushed (fire-and-forget).
    detached(this.log, 'image upload for pushed rows', this.images.uploadForEntries(ackedEntries));
    await this.engine.patchState({
      lastPushedId: acked.length ? acked[acked.length - 1] : undefined,
      lastPushAt: new Date(),
      pendingOutbox: await this.engine.pendingCount(),
    });
    // Marked here rather than in the loop, because this is where the round
    // trip actually happened: the peer answered, so it is there. The loop
    // used to decide this from "the queue is empty", which is true of every
    // idle box whether or not anyone is listening.
    await this.patchOnline(true);
    // full batch ⇒ probably more
    return { drainedAll: batch.length < this.cfg.batchSize, spoke: true };
  }

  // ---------------------------------------------------------------------
  // Downstream: peer changes → apply locally
  // ---------------------------------------------------------------------
  private async pullLoop() {
    // HTTP has to ask repeatedly; the socket is told. Both still run a loop,
    // because the socket one is the backstop that repairs a missed push.
    const idleMs = this.transport?.name === 'socket' ? this.cfg.socketCatchUpMs : 0;

    while (!this.stopped) {
      try {
        await this.catchUp();
        await this.patchOnline(true);
      } catch (err: any) {
        if (this.stopped) break;
        await this.patchOnline(false, `pull: ${err?.message ?? err}`);
        await this.sleep(this.cfg.reconnectMs);
        continue;
      }
      if (idleMs) await this.sleep(idleMs);
    }
  }

  /** Fetch and apply everything the peer has after our cursor. */
  private async catchUp(): Promise<void> {
    if (!this.transport) return;
    const cursor = await this.engine.getCursor();
    const res = await this.transport.pull(cursor.toString(), this.cfg.branchId);
    await this.enqueueApply(res);
  }

  /**
   * Apply one delivery, one at a time.
   *
   * Applies must not overlap: two concurrent batches could advance the cursor
   * past changes the other has not written yet, and the gap would never be
   * re-read.
   */
  private enqueueApply(res: PullResponse): Promise<void> {
    this.applying = this.applying.then(() => this.applyIncoming(res)).catch((e) => {
      this.log.warn(`apply: ${e?.message ?? e}`);
    });
    return this.applying;
  }

  private async applyIncoming(res: PullResponse): Promise<void> {
    if (res?.reset) return this.onReset();
    if (!res?.entries?.length) return;
    const entries = res.entries.map(fromWire);
    const applied = await this.engine.apply(entries);
    // Pull down any image files these rows reference (fire-and-forget).
    detached(this.log, 'image fetch for applied rows', this.images.onEntries(entries));
    // The cursor always advances now. Nothing in a batch can hold it back:
    // what apply could not land is parked and retried on its own, so holding
    // position would re-deliver rows already dealt with and stall the ones
    // behind them — which is the jam this card is about.
    await this.engine.patchState({
      lastPullAt: new Date(),
      lastPulledCursor: BigInt(res.nextCursor),
    });
    if (applied.conflicts) this.log.warn(`pull: ${applied.conflicts} conflict(s) logged`);
    if (applied.parked) {
      this.log.warn(
        `pull: ${applied.parked} entr${applied.parked === 1 ? 'y' : 'ies'} set aside; the rest of the queue carried on`,
      );
    }
  }

  /**
   * The remote pruned history past our cursor, so we can't catch up
   * incrementally without a gap. Applying `applySnapshot` in place would need
   * an empty database (it INSERTs, not upserts) and could drop this box's own
   * un-pushed writes — so we don't auto-wipe. We surface it loudly and hold;
   * the box is re-provisioned (owner login) to bootstrap a fresh snapshot. The
   * throttle keeps an HTTP client from spinning on the immediate reset reply.
   */
  private async onReset(): Promise<void> {
    const msg = 'fell behind the remote retention window — re-provision this box to bootstrap a fresh snapshot';
    this.log.error(`sync: RESET from remote — ${msg}`);
    await this.engine.patchState({ lastPullAt: new Date(), lastError: `sync: ${msg}` });
    await this.sleep(this.cfg.reconnectMs);
  }

  // ---------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------
  private async patchOnline(online: boolean, error?: string) {
    await this.engine
      .patchState({
        online,
        lastError: error ?? null,
        ...(online ? { lastOnlineAt: new Date() } : {}),
      })
      .catch(() => undefined);
    if (!online && error) {
      this.log.warn(error);
      // "On every error", per R7 — a box that only spoke every two minutes
      // would hide the first two minutes of every outage, which is most of
      // the short ones.
      this.reportHealthSoon();
    }
  }

  /**
   * Tell the server how this box is doing.
   *
   * Every two minutes, and again whenever something goes wrong. Nothing waits
   * on it and nothing depends on the answer: a box whose report does not
   * arrive is still a working till, and a peer that does not collect health
   * yet simply has nowhere to put it.
   *
   * Rate-limited, because errors come in bursts — a flapping socket produces
   * one every few seconds, and a report per flap tells the server nothing it
   * did not already know from the first.
   */
  private reportHealthSoon(): void {
    const now = Date.now();
    if (now - this.lastHealthAt < HEALTH_MIN_GAP_MS) return;
    this.lastHealthAt = now;
    detached(this.log, 'health report', this.reportHealth());
  }

  private async reportHealth(): Promise<void> {
    const send = this.transport?.sendHealth;
    if (!send || !this.transport) return;
    // No try of its own: every call comes through detached(), which logs a
    // failure under this same name. A peer with no such endpoint yet, or one
    // that is simply down, costs that log line and nothing else — this is the
    // least important thing the box is doing.
    await send.call(this.transport, { ...(await this.engine.healthReport()), machine: this.machine.report() });
  }

  /**
   * Commands from the cabinet (docs/ONLINE-ORDER-COMMANDS.md in the cloud
   * repo). The remote-commands module listens; this class only knows when to
   * say «go and look» — on start, on reconnect, when the cloud nudges — and
   * how to reach the cloud. Kept as a listener rather than an injected
   * service so the sync module does not depend on orders.
   */
  onCommandNudge(fn: () => void): void {
    this.commandListeners.push(fn);
  }

  private nudgeCommands(): void {
    for (const fn of this.commandListeners) {
      try {
        fn();
      } catch (e) {
        this.log.warn(`command nudge failed: ${(e as Error).message}`);
      }
    }
  }

  private readonly commandListeners: (() => void)[] = [];

  /** Where to fetch commands: null while this box is not syncing. */
  commandEndpoint(): { remoteUrl: string; branchToken: string; selfNode: string; schema: string | null; branchId?: string } | null {
    if (this.cfg.role !== 'client' || !this.cfg.enabled || this.stopped || !this.transport) return null;
    if (!this.cfg.remoteUrl || !this.cfg.branchToken || this.suspendedReason()) return null;
    return {
      remoteUrl: this.cfg.remoteUrl,
      branchToken: this.cfg.branchToken,
      selfNode: this.cfg.selfNode,
      schema: this.cfg.schema ?? null,
      branchId: this.cfg.branchId,
    };
  }

  private lastHealthAt = 0;
  private readonly machine = new MachineProbe();
  private healthTimer?: ReturnType<typeof setInterval>;

  /**
   * Ask the cloud for this branch's licence and hand over whatever comes back.
   *
   * Plain HTTP on the transport's token, like `fetchRow`, whichever transport
   * is running. A failure costs the caller's `detached` log line. A 404 is an
   * answer, not a problem: only the cloud's own `NOT_ENFORCED` stands the box
   * down and only its `NO_LICENCE` ends that; anything unrecognised leaves
   * everything as it was. Redirects are not followed, so nothing but the cloud
   * can say either.
   *
   * Without a key on this box it does not ask at all.
   */
  private async fetchLicence(): Promise<void> {
    if (!this.licence?.enabled || this.fetchingLicence) return;
    this.fetchingLicence = true;
    this.licenceAskedAt = performance.now();
    try {
      const resp = await fetch(`${this.cfg.remoteUrl}/sync/licence`, {
        headers: {
          authorization: `Bearer ${this.cfg.branchToken}`,
          'x-sync-node': this.cfg.selfNode,
          ...(this.cfg.schema ? { 'x-sync-schema': this.cfg.schema } : {}),
        },
        redirect: 'manual',
        signal: AbortSignal.timeout(15_000),
      });
      if (resp.status === 404) {
        const body = (await resp.json().catch(() => null)) as { code?: unknown } | null;
        if (body?.code === 'NOT_ENFORCED') this.licence.standDown();
        if (body?.code === 'NO_LICENCE') this.licence.standBackUp();
        return;
      }
      if (!resp.ok) throw new Error(`${resp.status} ${resp.statusText}`);
      this.licence.accept(await resp.json(), 'cloud');
    } finally {
      this.fetchingLicence = false;
    }
  }

  /**
   * Is this phone free in the cloud (8 Dec 2026)? Phones are unique across
   * every cafe and this box holds only its own people, so a phone it thinks is
   * free may belong to someone at another cafe — and the user row would then
   * be parked in the cloud (23505): the person signs in on this till and
   * nowhere else. Asked before a phone is given to staff.
   *
   * `true` or `false` when the cloud answered; `null` when it could not say —
   * no binding, offline, or a cloud older than the question. The caller goes
   * ahead on `null`: a till that cannot hire while the internet is down is
   * worse than a clash super-admin shows as a parked row.
   */
  async phoneFreeInCloud(phone: string, userId?: string): Promise<boolean | null> {
    if (this.cfg.role !== 'client' || !this.cfg.remoteUrl || !this.cfg.branchToken) return null;
    try {
      const query = new URLSearchParams({ phone, ...(userId ? { userId } : {}) });
      const resp = await fetch(`${this.cfg.remoteUrl}/sync/phone?${query}`, {
        headers: { authorization: `Bearer ${this.cfg.branchToken}` },
        redirect: 'manual',
        signal: AbortSignal.timeout(4_000),
      });
      if (!resp.ok) return null;
      const body = (await resp.json().catch(() => null)) as { free?: unknown } | null;
      return typeof body?.free === 'boolean' ? body.free : null;
    } catch {
      return null;
    }
  }

  private licenceTimer?: ReturnType<typeof setInterval>;
  private fetchingLicence = false;
  private licenceAskedAt = -Infinity;

  private waitForWork(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pushWake = undefined;
        resolve();
      }, ms);
      this.pushWake = () => {
        clearTimeout(timer);
        this.pushWake = undefined;
        resolve();
      };
    });
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((r) => setTimeout(r, ms));
  }

  /** Exposed for tests / manual endpoints. */
  async runOnce(): Promise<{ pushedEmpty: boolean }> {
    const { drainedAll } = await this.pushOnce();
    return { pushedEmpty: drainedAll };
  }
}

// Keep WireEntry referenced for downstream type-only consumers.
export type { WireEntry };

import { Inject, Injectable, Logger } from '@nestjs/common';
import { existsSync } from 'fs';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'fs/promises';
import { dirname, join } from 'path';
import { PrismaService } from '../../common/prisma/prisma.service';
import { SYNC_CONFIG } from './sync.config';
import type { SyncConfig } from './sync.config';
import type { OutboxEntry } from './sync.types';

interface ImageRef {
  id: string;
  folderName: string;
  ext: string;
}

/**
 * Keeps the cafe box's image files in step with what it has synced.
 *
 * The `images` table replicates like any other row, so the box always knows
 * which files it *should* have — but the bytes themselves live on the remote's
 * disk and never travel over the sync channel. This service closes that gap:
 * it downloads each image from the remote's media endpoint into the local
 * `public/images` tree, the very path the app already serves photos from. Once
 * mirrored, menus render on the LAN with no internet at all.
 *
 * Two ways in:
 *   - {@link onEntries} reacts to freshly pulled image rows and fetches just
 *     those — the fast path while syncing is live.
 *   - {@link reconcile} sweeps the whole table for any file still missing — the
 *     backstop that runs at startup and repairs anything the fast path missed
 *     (a download that failed while offline, a branch just provisioned).
 *
 * Everything here is best-effort: a file that can't be fetched now is simply
 * retried on the next sweep, and never blocks replication.
 */
@Injectable()
export class ImageMirrorService {
  private readonly log = new Logger(ImageMirrorService.name);
  private readonly concurrency = 6;
  private sweeping = false;
  private sweepQueued = false;
  private uploading = false;
  private uploadQueued = false;

  constructor(
    private readonly prisma: PrismaService,
    @Inject(SYNC_CONFIG) private readonly cfg: SyncConfig,
  ) {}

  /** Local root the app serves images from: <cwd>/public/images/<folder>/<id>.<ext>. */
  private localRoot(): string {
    return process.env.LOCAL_MEDIA_ROOT || join(process.cwd(), 'public', 'images');
  }

  /** Remote media base, e.g. https://api.example.com/media — or null if unknown. */
  private mediaBase(): string | null {
    if (this.cfg.remoteMediaUrl) return this.cfg.remoteMediaUrl;
    if (!this.cfg.remoteUrl) return null;
    try {
      return `${new URL(this.cfg.remoteUrl).origin}/media`;
    } catch {
      return null;
    }
  }

  private localPath(img: ImageRef): string {
    return join(this.localRoot(), img.folderName, `${img.id}.${img.ext}`);
  }

  /**
   * The images this box should hold: those its own branch's menu references —
   * dish/category/combo photos, the branch logo/cover, and any variant children
   * of them. A cafe box is one branch, so mirroring another branch's photos
   * (the sync feed is not branch-scoped for the images table) would waste disk
   * and bandwidth for pictures it can never show.
   *
   * With no branch configured we fall back to every image, so a non-provisioned
   * or test setup still works.
   */
  private async branchImages(): Promise<ImageRef[]> {
    const branchId = this.cfg.branchId;
    if (!branchId) {
      return this.prisma.image.findMany({ select: { id: true, folderName: true, ext: true } });
    }
    const referenced = `(
      SELECT image_id FROM dishes     WHERE branch_id = $1::uuid AND image_id IS NOT NULL
      UNION SELECT image_id FROM categories WHERE branch_id = $1::uuid AND image_id IS NOT NULL
      UNION SELECT image_id FROM combos      WHERE branch_id = $1::uuid AND image_id IS NOT NULL
      UNION SELECT logo_image_id  FROM branches WHERE id = $1::uuid AND logo_image_id  IS NOT NULL
      UNION SELECT cover_image_id FROM branches WHERE id = $1::uuid AND cover_image_id IS NOT NULL
    )`;
    return this.prisma.$queryRawUnsafe<ImageRef[]>(
      `SELECT i.id, i.folder_name AS "folderName", i.ext
         FROM images i
        WHERE i.id IN ${referenced}
           OR i.parent_image_id IN ${referenced}`,
      branchId,
    );
  }

  /** Download the images referenced by a freshly applied batch, if any. */
  async onEntries(entries: OutboxEntry[]): Promise<void> {
    const base = this.mediaBase();
    if (!base) return;
    const wanted: ImageRef[] = [];
    for (const e of entries) {
      if (e.tableName !== 'images') continue;
      if (e.op === 'DELETE' || !e.payload) continue; // orphan files are harmless; a sweep can prune later
      const ref = this.refFromPayload(e.payload);
      if (ref && this.isMyBranch(ref)) wanted.push(ref);
    }
    if (wanted.length) await this.download(base, wanted);
  }

  /**
   * Fetch every image whose file is missing locally. Single-flight: a call
   * while a sweep is running just marks it to run once more afterwards, so a
   * burst of pulls collapses into one extra sweep rather than many.
   */
  async reconcile(): Promise<void> {
    if (this.sweeping) {
      this.sweepQueued = true;
      return;
    }
    const base = this.mediaBase();
    if (!base) return;
    this.sweeping = true;
    try {
      do {
        this.sweepQueued = false;
        const all = await this.branchImages();
        const missing = all.filter((i) => !existsSync(this.localPath(i)));
        if (missing.length) {
          const { ok, fail } = await this.download(base, missing);
          this.log.log(`image mirror: ${ok} fetched, ${fail} pending, ${all.length - missing.length} already local`);
        }
      } while (this.sweepQueued);
    } catch (e: any) {
      this.log.warn(`image mirror sweep: ${e?.message ?? e}`);
    } finally {
      this.sweeping = false;
    }
  }

  /**
   * Drop the mirrored per-branch caches when a box is re-provisioned to a new
   * branch. Only the downloaded `<branchId>/…` folders are removed — the flat
   * seed folders (dishes/categories/combos/extras) ship with the app and are
   * left in place.
   */
  async clearLocal(): Promise<void> {
    const seed = new Set(['dishes', 'categories', 'combos', 'extras']);
    let entries: string[] = [];
    try {
      entries = await readdir(this.localRoot());
    } catch {
      return; // nothing mirrored yet
    }
    await Promise.all(
      entries
        .filter((name) => !seed.has(name))
        .map((name) => rm(join(this.localRoot(), name), { recursive: true, force: true }).catch(() => undefined)),
    );
  }

  // ---------------------------------------------------------------------
  // Upstream: a photo created on this box → the remote's media tree
  // ---------------------------------------------------------------------

  /** Upload the files for image rows this box just pushed, so a dish created
   *  offline shows its photo everywhere once the box is back online. */
  async uploadForEntries(entries: OutboxEntry[]): Promise<void> {
    if (!this.canUpload()) return;
    for (const e of entries) {
      if (e.tableName !== 'images' || e.op === 'DELETE' || !e.payload) continue;
      const ref = this.refFromPayload(e.payload);
      if (ref) await this.uploadOne(ref);
    }
  }

  /**
   * Push up any locally-authored image whose file the remote is still missing.
   * Backfills photos created before this feature, or whose upload failed after
   * the row had already synced. Single-flight, same as {@link reconcile}.
   *
   * Only images this box authored are considered: those use a flat folder
   * (dishes/categories/…), whereas files pulled from the remote live under
   * "<branchId>/<kind>" and are the remote's to serve, not ours to push back.
   */
  async reconcileUpstream(): Promise<void> {
    if (this.uploading) {
      this.uploadQueued = true;
      return;
    }
    if (!this.canUpload()) return;
    const mediaBase = this.mediaBase();
    this.uploading = true;
    try {
      do {
        this.uploadQueued = false;
        const all = await this.prisma.image.findMany({
          select: { id: true, folderName: true, ext: true },
        });
        const mine = all.filter((i) => !i.folderName.includes('/') && existsSync(this.localPath(i)));
        let up = 0;
        let fail = 0;
        for (const ref of mine) {
          if (mediaBase && (await this.remoteHas(mediaBase, ref))) continue; // already there
          (await this.uploadOne(ref)) ? up++ : fail++;
        }
        if (up || fail) this.log.log(`image mirror ↑: ${up} uploaded, ${fail} pending`);
      } while (this.uploadQueued);
    } catch (e: any) {
      this.log.warn(`image upstream sweep: ${e?.message ?? e}`);
    } finally {
      this.uploading = false;
    }
  }

  private canUpload(): boolean {
    return !!this.cfg.remoteUrl && !!this.cfg.branchToken;
  }

  /** Is the file already on the remote's media host? */
  private async remoteHas(mediaBase: string, ref: ImageRef): Promise<boolean> {
    try {
      const res = await fetch(`${mediaBase}/${ref.folderName}/${ref.id}.${ref.ext}`, { method: 'HEAD' });
      return res.ok;
    } catch {
      return false;
    }
  }

  /** POST one file to the remote sync host's media endpoint. */
  private async uploadOne(ref: ImageRef): Promise<boolean> {
    const src = this.localPath(ref);
    if (!existsSync(src)) return false; // can't upload what we don't have
    const base = this.cfg.remoteUrl; // the sync host accepts the upload (writes the media tree)
    if (!base || !this.cfg.branchToken) return false;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 30_000);
    try {
      const buf = await readFile(src);
      const form = new FormData();
      form.append('file', new Blob([buf]), `${ref.id}.${ref.ext}`);
      const q = `folder=${encodeURIComponent(ref.folderName)}&id=${encodeURIComponent(ref.id)}&ext=${encodeURIComponent(ref.ext)}`;
      const res = await fetch(`${base}/sync/media?${q}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.cfg.branchToken}` },
        body: form,
        signal: ctrl.signal,
      });
      return res.ok;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * On the live path we can't cheaply join to menu tables (the referencing row
   * may not have been applied yet), so scope by the folder convention: the
   * remote stores a branch's images under "<branchId>/<kind>". A flat folder
   * (no "/") is shared seed / a local upload — kept. Anything under a different
   * branch's prefix is skipped; the next {@link reconcile} is the authority.
   */
  private isMyBranch(ref: ImageRef): boolean {
    const branchId = this.cfg.branchId;
    if (!branchId) return true;
    if (!ref.folderName.includes('/')) return true; // flat (seed / local upload)
    return ref.folderName.startsWith(`${branchId}/`);
  }

  private refFromPayload(p: Record<string, unknown>): ImageRef | null {
    const id = (p.id ?? (p as any).ID) as string | undefined;
    const folderName = (p.folder_name ?? (p as any).folderName) as string | undefined;
    const ext = p.ext as string | undefined;
    if (!id || !folderName || !ext) return null;
    return { id, folderName, ext };
  }

  /** Download a set of images with a small concurrency cap. */
  private async download(base: string, refs: ImageRef[]): Promise<{ ok: number; fail: number }> {
    let ok = 0;
    let fail = 0;
    let cursor = 0;
    const worker = async () => {
      while (cursor < refs.length) {
        const ref = refs[cursor++];
        (await this.fetchOne(base, ref)) ? ok++ : fail++;
      }
    };
    await Promise.all(Array.from({ length: Math.min(this.concurrency, refs.length) }, worker));
    return { ok, fail };
  }

  /** Fetch one file to its local path. Returns false on any failure (retried next sweep). */
  private async fetchOne(base: string, ref: ImageRef): Promise<boolean> {
    const dest = this.localPath(ref);
    if (existsSync(dest)) return true;
    const url = `${base}/${ref.folderName}/${ref.id}.${ref.ext}`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 30_000);
    try {
      const res = await fetch(url, { signal: ctrl.signal });
      if (!res.ok) return false;
      const buf = Buffer.from(await res.arrayBuffer());
      await mkdir(dirname(dest), { recursive: true });
      const tmp = `${dest}.tmp`;
      await writeFile(tmp, buf);
      await rename(tmp, dest); // atomic swap so the app never serves a half-written file
      return true;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }
}

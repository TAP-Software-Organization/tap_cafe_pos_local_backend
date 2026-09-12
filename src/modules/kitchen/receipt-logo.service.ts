import { Injectable, Logger } from '@nestjs/common';
import { mkdir, readFile, rm, writeFile } from 'fs/promises';
import { dirname, join } from 'path';
import { httpFail } from '../../common/utils/http-fail';
import { RasterLogo, rasterize } from './receipt-logo';

/// Where the logo lives on the box.
///
/// A file rather than a database row on purpose: it is a property of this
/// till's paper, not of the branch's data, and putting it in the database
/// would replicate a picture to every other box through the sync engine.
const LOGO_PATH =
  process.env.RECEIPT_LOGO_PATH ?? join(process.cwd(), 'data', 'receipt-logo.png');

/// Big enough for any logo worth printing at 576 dots, small enough that a
/// mis-picked photograph is refused rather than quietly chewed on.
const MAX_BYTES = 2 * 1024 * 1024;

/// The cafe's logo at the top of a guest's bill.
///
/// Only the guest's bill: a kitchen ticket is read once, torn off and thrown
/// away, and the seconds a raster costs are seconds the pass is not cooking.
@Injectable()
export class ReceiptLogoService {
  private readonly logger = new Logger(ReceiptLogoService.name);

  /// The built command, kept between prints. Rasterising is cheap but not
  /// free, and a receipt prints on every table that settles up.
  private cached: RasterLogo | null = null;
  private loaded = false;

  /// The bytes to print, or null when the cafe has not given us a logo.
  async command(): Promise<Buffer | null> {
    const logo = await this.current();
    return logo?.command ?? null;
  }

  /// What the logo looks like as the printer will print it, for the console.
  async preview(): Promise<RasterLogo | null> {
    return this.current();
  }

  /// Store a new logo, having checked it actually prints.
  async save(png: Buffer): Promise<RasterLogo> {
    if (png.length > MAX_BYTES) {
      httpFail(400, 'That file is too large for a receipt logo');
    }

    let logo: RasterLogo;
    try {
      logo = rasterize(png);
    } catch {
      // The console shows this to whoever picked the file, so it says what
      // kind of file to pick rather than naming a decoder.
      httpFail(400, 'That file is not a PNG the printer can use');
    }

    await mkdir(dirname(LOGO_PATH), { recursive: true });
    await writeFile(LOGO_PATH, png);
    this.cached = logo;
    this.loaded = true;
    this.logger.log(`receipt logo saved: ${logo.width}x${logo.height} dots`);
    return logo;
  }

  /// Back to a bill with no logo on it.
  async clear(): Promise<void> {
    await rm(LOGO_PATH, { force: true });
    this.cached = null;
    this.loaded = true;
  }

  private async current(): Promise<RasterLogo | null> {
    if (this.loaded) return this.cached;
    try {
      const png = await readFile(LOGO_PATH);
      this.cached = rasterize(png);
    } catch {
      // No logo, or one that no longer decodes. Neither is a reason to hold
      // up a bill: the receipt simply prints without it.
      this.cached = null;
    }
    this.loaded = true;
    return this.cached;
  }
}

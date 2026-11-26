import { PNG } from 'pngjs';

/// Dots across an 80mm roll. The rest of the printer code counts characters
/// (ROLL_WIDTH = 48); a raster counts dots, and these are the same paper.
export const ROLL_DOTS = 576;
/// Dots across a 58mm roll (32 columns at 12 dots a character).
export const NARROW_ROLL_DOTS = 384;

/// Dots across the paper a printer is set to, by the same rule the text
/// builders use: 58 is the narrow roll, anything else prints as 80.
export const rollDots = (paperWidth?: number | null): number =>
  paperWidth === 58 ? NARROW_ROLL_DOTS : ROLL_DOTS;

/// Anything lighter than this is paper, anything darker is ink.
///
/// Thermal printing has one bit: there is no grey to fall back on. Halfway is
/// the least wrong place to cut, and a logo that survives it is a logo that
/// was always going to print — flat black on white.
const INK_THRESHOLD = 128;

/// A logo as the printer will actually put it on paper.
export interface RasterLogo {
  /// The ESC/POS bytes: `GS v 0`, raster bit image.
  command: Buffer;
  width: number;
  height: number;
  /// What the shop will see: the same 1-bit picture, as a PNG, so the console
  /// can show it before anyone feeds paper to it.
  preview: Buffer;
}

/// Turn an uploaded PNG into something a thermal head can print.
///
/// Scaled down to fit the roll if it is wider (never up — enlarging a small
/// logo only prints its own pixels bigger), centred if it is narrower, and cut
/// to black and white at the threshold above. Transparency counts as paper,
/// which is what a logo exported with a transparent background expects.
export function rasterize(png: Buffer, maxDots = ROLL_DOTS): RasterLogo {
  const image = PNG.sync.read(png);

  const scale = image.width > maxDots ? maxDots / image.width : 1;
  const width = Math.max(1, Math.round(image.width * scale));
  const height = Math.max(1, Math.round(image.height * scale));

  // Nearest neighbour rather than an average: at one bit an averaged edge is
  // a dithered edge, and a logo's outline matters more than its smoothness.
  const ink: boolean[] = new Array(width * height);
  for (let y = 0; y < height; y++) {
    const sourceY = Math.min(image.height - 1, Math.floor(y / scale));
    for (let x = 0; x < width; x++) {
      const sourceX = Math.min(image.width - 1, Math.floor(x / scale));
      const at = (sourceY * image.width + sourceX) << 2;
      const alpha = image.data[at + 3];
      // Luma, not a plain average: the eye reads green as most of brightness,
      // and a logo cut on the wrong weights loses its lettering first.
      const luma =
        0.299 * image.data[at] +
        0.587 * image.data[at + 1] +
        0.114 * image.data[at + 2];
      ink[y * width + x] = alpha > 32 && luma < INK_THRESHOLD;
    }
  }

  // Centred on the roll. The printer has no notion of alignment for a raster:
  // it starts at the left margin, so the padding is part of the picture.
  const offset = Math.floor((maxDots - width) / 2);
  const rowBytes = Math.ceil(maxDots / 8);
  const bitmap = Buffer.alloc(rowBytes * height, 0);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (!ink[y * width + x]) continue;
      const dot = offset + x;
      bitmap[y * rowBytes + (dot >> 3)] |= 0x80 >> (dot & 7);
    }
  }

  //  GS v 0  m xL xH yL yH  data — mode 0, normal size.
  const head = Buffer.from([
    0x1d,
    0x76,
    0x30,
    0x00,
    rowBytes & 0xff,
    (rowBytes >> 8) & 0xff,
    height & 0xff,
    (height >> 8) & 0xff,
  ]);

  return {
    command: Buffer.concat([head, bitmap]),
    width,
    height,
    preview: toPreview(ink, width, height),
  };
}

/// The 1-bit result as a PNG, so a screen can show what paper will show.
function toPreview(ink: boolean[], width: number, height: number): Buffer {
  const out = new PNG({ width, height });
  for (let i = 0; i < width * height; i++) {
    const value = ink[i] ? 0 : 255;
    const at = i << 2;
    out.data[at] = value;
    out.data[at + 1] = value;
    out.data[at + 2] = value;
    out.data[at + 3] = 255;
  }
  return PNG.sync.write(out);
}

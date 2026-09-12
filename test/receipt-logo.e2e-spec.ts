import { PNG } from 'pngjs';
import { rasterize, ROLL_DOTS } from '../src/modules/kitchen/receipt-logo';

/// A logo on a thermal printer is one bit per dot: black or paper, nothing in
/// between. These check the cut lands where a shop would expect it.
describe('the receipt logo', () => {
  /// A PNG of one flat colour, so the threshold is the only thing being read.
  function solid(
    width: number,
    height: number,
    rgba: [number, number, number, number],
  ): Buffer {
    const png = new PNG({ width, height });
    for (let i = 0; i < width * height; i++) {
      const at = i << 2;
      png.data[at] = rgba[0];
      png.data[at + 1] = rgba[1];
      png.data[at + 2] = rgba[2];
      png.data[at + 3] = rgba[3];
    }
    return PNG.sync.write(png);
  }

  /// Every ink dot in the raster the printer is handed.
  function inkDots(command: Buffer, height: number): number {
    const rowBytes = Math.ceil(ROLL_DOTS / 8);
    let dots = 0;
    for (let i = 8; i < 8 + rowBytes * height; i++) {
      for (let bit = 0; bit < 8; bit++) {
        if (command[i] & (0x80 >> bit)) dots++;
      }
    }
    return dots;
  }

  it('prints black as ink and white as paper', () => {
    const black = rasterize(solid(64, 8, [0, 0, 0, 255]));
    const white = rasterize(solid(64, 8, [255, 255, 255, 255]));

    expect(inkDots(black.command, black.height)).toBe(64 * 8);
    expect(inkDots(white.command, white.height)).toBe(0);
  });

  it('treats a transparent background as paper', () => {
    // A logo exported with transparency expects the paper to show through,
    // not a black square where the background was.
    const clear = rasterize(solid(32, 4, [0, 0, 0, 0]));

    expect(inkDots(clear.command, clear.height)).toBe(0);
  });

  it('scales a wide logo down to the roll', () => {
    const wide = rasterize(solid(1200, 100, [0, 0, 0, 255]));

    expect(wide.width).toBe(ROLL_DOTS);
    // Proportions kept: a squashed logo is worse than a smaller one.
    expect(wide.height).toBe(Math.round((100 * ROLL_DOTS) / 1200));
  });

  it('leaves a small logo its own size and centres it', () => {
    const small = rasterize(solid(100, 20, [0, 0, 0, 255]));
    const rowBytes = Math.ceil(ROLL_DOTS / 8);
    const firstRow = small.command.subarray(8, 8 + rowBytes);

    expect(small.width).toBe(100);
    // Enlarging a small logo only prints its own pixels bigger, so it is left
    // alone — and the padding around it is what centres it on the paper.
    const offset = Math.floor((ROLL_DOTS - 100) / 2);
    expect(firstRow[0]).toBe(0);
    expect(firstRow[offset >> 3] & (0x80 >> (offset & 7))).not.toBe(0);
  });

  it('starts with the raster command the printer expects', () => {
    const logo = rasterize(solid(16, 2, [0, 0, 0, 255]));

    // GS v 0, mode 0 — the bytes a thermal head reads as "a picture follows".
    expect([...logo.command.subarray(0, 4)]).toEqual([0x1d, 0x76, 0x30, 0x00]);
  });

  it('gives back a preview of exactly what will print', () => {
    const logo = rasterize(solid(40, 10, [10, 10, 10, 255]));
    const preview = PNG.sync.read(logo.preview);

    expect(preview.width).toBe(40);
    expect(preview.height).toBe(10);
    // Black in, black out — the shop sees the paper before feeding paper.
    expect(preview.data[0]).toBe(0);
  });

  it('refuses a file that is not a PNG', () => {
    expect(() => rasterize(Buffer.from('this is not an image'))).toThrow();
  });
});

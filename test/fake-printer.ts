import { AddressInfo, Server, createServer } from 'net';

/// A stand-in ESC/POS printer on localhost.
///
/// Real printers answer `DLE EOT n` with one status byte each and swallow
/// everything else, which is the whole of the protocol these tests care about.
/// Driving a real device is not an option in CI, and the interesting cases —
/// an empty roll, a lifted lid, a printer that answers nothing — cannot be
/// produced on demand anyway.
export class FakePrinter {
  private server?: Server;

  /// The four DLE EOT replies, as captured from a real printer at rest.
  status: number[] = [0x16, 0x12, 0x12, 0x12];

  /// Some printers never answer a status query. Set this to be one of them.
  mute = false;

  /// Everything written that was not a status query — the tickets.
  readonly received: Buffer[] = [];

  port = 0;

  async start(): Promise<number> {
    this.server = createServer((socket) => {
      socket.on('data', (chunk) => {
        let i = 0;
        while (i < chunk.length) {
          if (chunk[i] === 0x10 && chunk[i + 1] === 0x04) {
            const query = chunk[i + 2];
            if (!this.mute) socket.write(Buffer.from([this.status[query - 1]]));
            i += 3;
            continue;
          }
          // Everything from here is ticket data.
          this.received.push(chunk.subarray(i));
          break;
        }
      });
      socket.on('error', () => undefined);
    });

    await new Promise<void>((resolve) => this.server!.listen(0, '127.0.0.1', resolve));
    this.port = (this.server!.address() as AddressInfo).port;
    return this.port;
  }

  /// What came out, read back the way the printer would render it. Tickets
  /// are written in PC866, so comparing them against a UTF-8 string without
  /// decoding first only ever matches the ASCII half.
  get printed(): string {
    return decodeCp866(Buffer.concat(this.received));
  }

  /// The same, with the bytes the printer acts on rather than prints taken
  /// out — what a person reads off the paper. Assertions about layout belong
  /// here: a bold or size escape sitting between two cells is invisible on
  /// the roll but breaks a match on the raw string.
  get printedText(): string {
    return this.printed.replace(
      /\x1b@|\x1bB..|\x1bt.|\x1bE.|\x1ba.|\x1bd.|\x1bm|\x1d!.|\x1c\.|\x1b3.|\x1b2/g,
      '',
    );
  }

  reset(): void {
    this.received.length = 0;
    this.status = [0x16, 0x12, 0x12, 0x12];
    this.mute = false;
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    await new Promise<void>((resolve) => this.server!.close(() => resolve()));
    this.server = undefined;
  }
}

/// Status bytes for the conditions worth testing, taken off a real printer.
export const PRINTER_STATUS = {
  ready: [0x16, 0x12, 0x12, 0x12],
  coverOpen: [0x1e, 0x36, 0x12, 0x72],
  outOfPaper: [0x16, 0x12, 0x12, 0x72],
  paperLow: [0x16, 0x12, 0x12, 0x1e],
};

/// PC866 back to Unicode: the Russian alphabet and the box-drawing set the
/// receipt's table is ruled with. Everything else in a ticket is ASCII.
const CP866_BOX_BACK: Record<number, string> = {
  0xc4: '─', 0xb3: '│',
  0xda: '┌', 0xc2: '┬', 0xbf: '┐',
  0xc3: '├', 0xc5: '┼', 0xb4: '┤',
  0xc0: '└', 0xc1: '┴', 0xd9: '┘',
};

export function decodeCp866(bytes: Buffer): string {
  let out = '';
  for (const byte of bytes) {
    if (byte < 0x80) {
      out += String.fromCharCode(byte);
    } else if (CP866_BOX_BACK[byte]) {
      out += CP866_BOX_BACK[byte];
    } else if (byte >= 0x80 && byte <= 0x9f) {
      out += String.fromCharCode(byte - 0x80 + 0x410); // А..Я
    } else if (byte >= 0xa0 && byte <= 0xaf) {
      out += String.fromCharCode(byte - 0xa0 + 0x430); // а..п
    } else if (byte >= 0xe0 && byte <= 0xef) {
      out += String.fromCharCode(byte - 0xe0 + 0x440); // р..я
    } else if (byte === 0xf0) {
      out += 'Ё';
    } else if (byte === 0xf1) {
      out += 'ё';
    } else {
      out += '?';
    }
  }
  return out;
}

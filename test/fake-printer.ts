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

  get printed(): string {
    return Buffer.concat(this.received).toString('binary');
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

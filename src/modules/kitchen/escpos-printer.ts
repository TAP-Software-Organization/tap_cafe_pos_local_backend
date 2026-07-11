import { Socket } from 'net';
import { Logger } from '@nestjs/common';

const ESC = '\x1b';
const INIT = `${ESC}@`;
const BOLD_ON = `${ESC}E1`;
const BOLD_OFF = `${ESC}E0`;
const CUT = `${ESC}m`;

const logger = new Logger('EscPosPrinter');

/// Minimal ESC/POS ticket builder — enough to be a real, if unstyled,
/// kitchen ticket. Swap for node-thermal-printer later if richer formatting
/// (barcodes, QR, font sizing) is ever needed.
export function buildTicket(params: {
  stationName: string;
  orderNumber: number;
  tableLabel?: string;
  items: { name: string; quantity: number; note?: string | null; details: string[] }[];
}): string {
  const lines: string[] = [];
  lines.push(INIT);
  lines.push(BOLD_ON + params.stationName.toUpperCase() + BOLD_OFF);
  lines.push(`Order #${params.orderNumber}${params.tableLabel ? ' — ' + params.tableLabel : ''}`);
  lines.push('------------------------------');
  for (const item of params.items) {
    lines.push(`${item.quantity}x ${item.name}`);
    for (const detail of item.details) lines.push(`   ${detail}`);
    if (item.note) lines.push(`   note: ${item.note}`);
  }
  lines.push('------------------------------');
  lines.push(new Date().toLocaleString());
  lines.push('\n\n');
  lines.push(CUT);
  return lines.join('\n');
}

/// Best-effort raw TCP send — a printer being offline should never block
/// the kitchen from cooking. Callers log/inspect the result but never throw.
export function sendTicket(
  ip: string,
  port: number,
  ticket: string,
  timeoutMs = 3000,
): Promise<{ success: boolean; error?: string }> {
  return new Promise((resolve) => {
    const socket = new Socket();
    let settled = false;
    const finish = (result: { success: boolean; error?: string }) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(result);
    };

    socket.setTimeout(timeoutMs);
    socket.on('timeout', () => finish({ success: false, error: 'timeout' }));
    socket.on('error', (err) => {
      logger.warn(`Print to ${ip}:${port} failed: ${err.message}`);
      finish({ success: false, error: err.message });
    });
    socket.connect(port, ip, () => {
      socket.write(ticket, (err) => {
        if (err) finish({ success: false, error: err.message });
        else finish({ success: true });
      });
    });
  });
}

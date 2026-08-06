import { Socket } from 'net';
import { Logger } from '@nestjs/common';

const ESC = '\x1b';
const INIT = `${ESC}@`;
const BOLD_ON = `${ESC}E1`;
const BOLD_OFF = `${ESC}E0`;
const CUT = `${ESC}m`;

const logger = new Logger('EscPosPrinter');

/// Customer/staff free-text (item + order notes, names) is attacker-influenced
/// — notably from the unauthenticated table tablet. Strip every control byte
/// so it can't smuggle raw ESC/POS commands (cut, open cash drawer, feed the
/// whole roll) into a ticket. Printable chars and spaces only; the builder
/// adds its own line breaks.
function sanitize(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\x00-\x1f\x7f]/g, ' ').trimEnd();
}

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
    lines.push(`${item.quantity}x ${sanitize(item.name)}`);
    for (const detail of item.details) lines.push(`   ${sanitize(detail)}`);
    if (item.note) lines.push(`   note: ${sanitize(item.note)}`);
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

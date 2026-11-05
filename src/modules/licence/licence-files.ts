import * as fs from 'fs';
import * as path from 'path';
import { boxBindingPath } from '../../common/box-binding';

/// Beside `sync-config.json`: both belong to the machine, not to the source.
export function licencePath(): string {
  return path.join(path.dirname(boxBindingPath()), 'licence.json');
}

export function licenceTimePath(): string {
  return path.join(path.dirname(boxBindingPath()), 'licence-clock.json');
}

/// The file's text, or null if there is none. Any other failure is thrown: a
/// file that exists and cannot be read is worth a log line, a missing one is not.
export function readIfPresent(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (e: any) {
    if (e?.code === 'ENOENT') return null;
    throw e;
  }
}

/// Whole or not at all, and readable only by the owner: written beside the
/// target, flushed, then renamed over it, so a power cut leaves the old file
/// or the new one and never half of either.
export function writeAtomic(file: string, contents: string): void {
  const temp = `${file}.${process.pid}.tmp`;
  const fd = fs.openSync(temp, 'w', 0o600);
  try {
    // A temp file left by a crash keeps its old mode through open().
    fs.fchmodSync(fd, 0o600);
    fs.writeSync(fd, contents);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(temp, file);
}

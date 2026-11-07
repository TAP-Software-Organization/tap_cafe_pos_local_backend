import type { Logger } from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';

/**
 * Replace a file whole or not at all, readable by this box's user alone.
 *
 * Written beside the target, flushed, then renamed over it, so a power cut
 * leaves the old file or the new one and never half of either. Every file the
 * box keeps for itself goes through here: the sync record, which holds the
 * token, and the licence with its clock.
 *
 * The fchmod is there for a temp file left by a crash, which keeps its mode
 * when opened again.
 */
export function writeFileAtomic(target: string, contents: string, log: Logger): void {
  const temp = `${target}.${process.pid}.tmp`;
  const fd = fs.openSync(temp, 'w', 0o600);
  try {
    fs.fchmodSync(fd, 0o600);
    // writeFileSync, not writeSync: on a full disk one write may land only
    // part of the data, and a truncated record now reads as "not bound".
    fs.writeFileSync(fd, contents);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(temp, target);
  flushDirectory(path.dirname(target), log);
}

/** The rename is not durable until the directory is. A failure is not a failed
 *  write, which has already happened, and some filesystems refuse this. */
function flushDirectory(dir: string, log: Logger): void {
  try {
    const fd = fs.openSync(dir, 'r');
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch (e: any) {
    log.warn(`could not flush ${dir}: ${e?.message ?? e}`);
  }
}

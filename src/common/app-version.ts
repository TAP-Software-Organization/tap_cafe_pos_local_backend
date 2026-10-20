import { readFileSync } from 'fs';
import { dirname, join } from 'path';

/// The name in this repo's package.json, so a package.json of something else
/// further up the tree is never mistaken for ours.
const PACKAGE_NAME = 'cafe-pos-local-backend';

let cached: string | null | undefined;

/// What this build calls itself — the version in package.json.
///
/// Read from the file, not from `npm_package_version`: npm sets that only for
/// `npm run …`, and a box started by systemd as `node dist/main` has no npm in
/// the way, so the health report went out with no version at all. The server
/// gates features on it (the courier's pickup amounts need a box at 1.1.0 or
/// later), so "no version" switched them off on every box.
///
/// Walks up from this file: src/common in development and tests, dist/common
/// in a build — package.json is two levels up either way, but walking keeps
/// it right if the build layout moves. Falls back to npm's variable, then
/// null rather than a guess.
export function appVersion(): string | null {
  if (cached !== undefined) return cached;
  cached = fromPackageJson(__dirname) ?? process.env.npm_package_version ?? null;
  return cached;
}

export function fromPackageJson(start: string): string | null {
  let dir = start;
  for (let i = 0; i < 6; i++) {
    try {
      const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
        name?: string;
        version?: string;
      };
      if (pkg.name === PACKAGE_NAME && typeof pkg.version === 'string') return pkg.version;
    } catch {
      // No package.json here (or not readable) — keep going up.
    }
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return null;
}

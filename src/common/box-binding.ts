import * as fs from 'fs';
import * as path from 'path';

/**
 * What cafe this box is bound to, and which binding it is on.
 *
 * `bindingId` changes every time the box is bound to a branch — including a
 * re-bind to the same one. It travels in every token this box issues, so
 * binding a box ends every session on it: a tablet holding a token from the
 * previous binding is told to sign in again rather than carrying on as
 * whoever it used to be.
 *
 * The same file the sync client keeps its branch credential in, read here
 * rather than injected because the auth path must not depend on the sync
 * module to answer "whose till is this".
 */
export interface BoxBinding {
  branchId: string | null;
  bindingId: string | null;
}

export function boxBindingPath(): string {
  return process.env.SYNC_CONFIG_PATH || path.join(process.cwd(), 'sync-config.json');
}

export function readBoxBinding(): BoxBinding {
  try {
    const c = JSON.parse(fs.readFileSync(boxBindingPath(), 'utf8'));
    return {
      branchId: c.branchId ? String(c.branchId) : null,
      bindingId: c.bindingId ? String(c.bindingId) : null,
    };
  } catch {
    // Never bound through the app. Env still has the last word on the branch.
    return { branchId: null, bindingId: null };
  }
}

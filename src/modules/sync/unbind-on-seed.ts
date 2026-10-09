import { existsSync, renameSync } from 'fs';
import { join } from 'path';

/**
 * Seeded data belongs to no cafe, so a box that holds it must not be speaking
 * for one.
 *
 * On 8 October a machine with a freshly seeded database still carried a live
 * branch token. Its re-binding attempt failed, it went on syncing as the
 * branch it used to be, and pushed the seed's demo tenant and branch straight
 * over a real cafe's rows on the server.
 *
 * The seed is documented as "empty boxes only". This makes that true rather
 * than merely written down: whatever binding was here is set aside, and the
 * box comes up asking to be bound again.
 *
 * Set aside, not deleted — the token in it is the only way back to that
 * branch if this was run on the wrong machine, and a copy on disk costs
 * nothing. Returns where it was put, or null when there was no binding.
 */
export function unbindThisBox(
  configPath = process.env.SYNC_CONFIG_PATH || join(process.cwd(), 'sync-config.json'),
  say: (message: string) => void = console.warn,
): string | null {
  if (!existsSync(configPath)) return null;

  const keep = `${configPath}.before-seed`;
  renameSync(configPath, keep);
  say(
    `seed: this box was bound to a branch; that binding has been set aside as ${keep}. ` +
      'Seeded data must never be pushed to a real cafe — provision the box again when you want it synced.',
  );
  return keep;
}

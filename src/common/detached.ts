import { Logger } from '@nestjs/common';

/**
 * Start work nobody is going to wait for, without betting the process on it.
 *
 * `void somePromise()` discards the promise *and* any chance to handle its
 * rejection, and since Node 15 an unhandled rejection exits the process. On a
 * box that is a cafe's only till that is the wrong trade by a wide margin: a
 * socket that timed out while nobody was listening must cost a log line, never
 * the service. One of these killed a live box on 8 October — the sync client
 * reconnected, fired `void this.catchUp()`, and the pull it started rejected
 * thirty seconds later into an empty room.
 *
 * So: fire-and-forget that still catches. Use it anywhere `void` would
 * otherwise appear in front of a promise.
 */
export function detached(log: Logger, label: string, work: unknown): void {
  // Handlers are allowed to be synchronous — `changeHandler?.(res)` returns
  // void when the peer registered a plain function — and there is nothing to
  // catch on those.
  if (!isThenable(work)) return;
  work.then(undefined, (err: unknown) => {
    log.warn(`${label}: ${errorText(err)}`);
  });
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as PromiseLike<unknown>).then === 'function'
  );
}

function errorText(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

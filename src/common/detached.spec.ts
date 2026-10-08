import { Logger } from '@nestjs/common';
import { detached } from './detached';

/// `void somePromise()` discards the rejection handler along with the promise,
/// and Node answers an unhandled rejection by ending the process. On this box
/// that process is a cafe's only till — so work nobody waits for still has to
/// be caught. One of these took a live box down on 8 October.
describe('starting work nobody waits for', () => {
  const log = () => {
    const warnings: string[] = [];
    const logger = { warn: (m: string) => warnings.push(m) } as unknown as Logger;
    return { logger, warnings };
  };

  /// Note on what is NOT asserted here: "the process did not exit".
  ///
  /// Jest runs a test's promises in its own context, and a rejection there is
  /// never reported to the host process — a control that deliberately leaked
  /// `void Promise.reject(...)` raised nothing, so an assertion on
  /// `unhandledRejection` would have passed against any implementation at all,
  /// including the broken one. It was removed rather than left as decoration.
  ///
  /// What is asserted instead is the mechanism underneath: that a rejection
  /// handler ran. A handler that runs is a rejection that is handled, which is
  /// exactly what keeps Node from ending the process. The end-to-end claim —
  /// pull the network out and the box keeps serving — belongs to the card's
  /// verify step, against a real box.

  it('says what failed and where it came from', async () => {
    const { logger, warnings } = log();

    detached(logger, 'reconnect catch-up', Promise.reject(new Error('sync:pull timed out')));
    await new Promise((r) => setTimeout(r, 10));

    expect(warnings).toEqual(['reconnect catch-up: sync:pull timed out']);
  });

  it('survives a rejection that is not an Error', async () => {
    const { logger, warnings } = log();

    detached(logger, 'odd', Promise.reject('just a string'));
    await new Promise((r) => setTimeout(r, 10));

    expect(warnings).toEqual(['odd: just a string']);
  });

  it('accepts a handler that was never asynchronous', async () => {
    // `changeHandler?.(res)` returns void when the peer registered a plain
    // function, and undefined has nothing to catch.
    const { logger, warnings } = log();

    expect(() => detached(logger, 'sync handler', undefined)).not.toThrow();
    expect(warnings).toHaveLength(0);
  });

  it('does not swallow a result that succeeded', async () => {
    const { logger, warnings } = log();

    detached(logger, 'fine', Promise.resolve('ok'));
    await new Promise((r) => setTimeout(r, 10));

    expect(warnings).toHaveLength(0);
  });
});

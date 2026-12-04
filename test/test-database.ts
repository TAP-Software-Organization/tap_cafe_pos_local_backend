/// Everything here runs against a real Postgres, on a database of its own.
///
/// These are integration tests on purpose: the rules worth protecting — who may
/// touch an order, what a paged query returns, when a table frees up — live in
/// SQL and Prisma, and a mocked client would only prove the mocks agree with
/// themselves. The cost is that a database has to be running.
///
/// The dev database is never touched: DATABASE_URL is rewritten to a `_test`
/// suffix before Nest ever reads it.
///
/// TEST_DATABASE_NAME in the environment picks another one, so two checkouts
/// running their suites at once do not reset each other's rows mid-test.
export const TEST_DATABASE_NAME = /^[a-z0-9_]+$/.test(process.env.TEST_DATABASE_NAME ?? '')
  ? process.env.TEST_DATABASE_NAME!
  : 'pos_local_test';

export function testDatabaseUrl(): string {
  const dev = process.env.DATABASE_URL;
  if (!dev) {
    throw new Error('DATABASE_URL is not set — copy .env.example to .env first');
  }
  const url = new URL(dev);
  url.pathname = `/${TEST_DATABASE_NAME}`;
  // Postgres hands out a hundred connections in all, and Prisma sizes its
  // pool for a server that owns the database — `cpus * 2 + 1`, which on a
  // developer's machine is around twenty, per client. One suite holds two of
  // those (the app it boots, and the fixture's own client), the dev box
  // running against the same Postgres holds a third, and a run that is only
  // ever sequential still walks into `FATAL: sorry, too many clients
  // already`. It surfaced as a 500 in whichever suite happened to be running
  // when the ceiling was hit — nothing to do with what that suite tests,
  // which is why it looked like flakiness.
  //
  // Nothing here needs a pool at all: the suites run one at a time and each
  // request is awaited. Five is already slack.
  url.searchParams.set('connection_limit', '5');
  // And wait for one rather than giving up, if the cap is ever reached.
  url.searchParams.set('pool_timeout', '30');
  return url.toString();
}

export function adminDatabaseUrl(): string {
  const dev = process.env.DATABASE_URL!;
  const url = new URL(dev);
  url.pathname = '/postgres';
  return url.toString();
}

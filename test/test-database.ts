/// Everything here runs against a real Postgres, on a database of its own.
///
/// These are integration tests on purpose: the rules worth protecting — who may
/// touch an order, what a paged query returns, when a table frees up — live in
/// SQL and Prisma, and a mocked client would only prove the mocks agree with
/// themselves. The cost is that a database has to be running.
///
/// The dev database is never touched: DATABASE_URL is rewritten to a `_test`
/// suffix before Nest ever reads it.
export const TEST_DATABASE_NAME = 'pos_local_test';

export function testDatabaseUrl(): string {
  const dev = process.env.DATABASE_URL;
  if (!dev) {
    throw new Error('DATABASE_URL is not set — copy .env.example to .env first');
  }
  const url = new URL(dev);
  url.pathname = `/${TEST_DATABASE_NAME}`;
  return url.toString();
}

export function adminDatabaseUrl(): string {
  const dev = process.env.DATABASE_URL!;
  const url = new URL(dev);
  url.pathname = '/postgres';
  return url.toString();
}

import { execSync } from 'node:child_process';
import { PrismaClient } from '@prisma/client';
import { config } from 'dotenv';
import { TEST_DATABASE_NAME, adminDatabaseUrl, testDatabaseUrl } from './test-database';

/// Creates the test database if it isn't there and brings it up to the current
/// migrations. Runs once for the whole suite — recreating it per file would
/// cost more than the tests do.
export default async function globalSetup(): Promise<void> {
  config();

  // Connects to the `postgres` database purely to create ours; no extra
  // dependency needed, the generated client can talk to any database.
  const admin = new PrismaClient({
    datasources: { db: { url: adminDatabaseUrl() } },
  });
  try {
    const existing = await admin.$queryRawUnsafe<{ datname: string }[]>(
      `SELECT datname FROM pg_database WHERE datname = '${TEST_DATABASE_NAME}'`,
    );
    if (existing.length === 0) {
      await admin.$executeRawUnsafe(`CREATE DATABASE "${TEST_DATABASE_NAME}"`);
    }
  } finally {
    await admin.$disconnect();
  }

  execSync('npx prisma migrate deploy', {
    stdio: 'inherit',
    env: { ...process.env, DATABASE_URL: testDatabaseUrl() },
  });
}

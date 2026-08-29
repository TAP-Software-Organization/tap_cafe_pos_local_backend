import { config } from 'dotenv';
import { testDatabaseUrl } from './test-database';

config();
// Point every Prisma client the app builds at the test database, before any
// module is imported.
process.env.DATABASE_URL = testDatabaseUrl();
process.env.JWT_SECRET ||= 'test-secret-that-is-long-enough-for-the-boot-check';

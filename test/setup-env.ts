import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config } from 'dotenv';
import { testDatabaseUrl } from './test-database';

config();
// Point every Prisma client the app builds at the test database, before any
// module is imported.
process.env.DATABASE_URL = testDatabaseUrl();
process.env.JWT_SECRET ||= 'test-secret-that-is-long-enough-for-the-boot-check';
// Логотип чека — это файл на диске кассы, а не данные базы. На машине, где
// его хоть раз загрузили, data/receipt-logo.png остаётся лежать, и чек в
// тестах начинает печататься с растровой картинкой: байты картинки попадают
// в текст чека и ломают проверки ширины строки. Тесты всегда печатают без
// логотипа; свой логотип проверяет receipt-logo.e2e-spec.
process.env.RECEIPT_LOGO_PATH ||= join(tmpdir(), 'tap-tests-no-receipt-logo.png');

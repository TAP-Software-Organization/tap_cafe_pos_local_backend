import { INestApplication, ValidationPipe } from '@nestjs/common';
import { tmpdir } from 'os';
import { join } from 'path';
import { Test } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
import { JwtService } from '@nestjs/jwt';
import { AppModule } from '../src/app.module';
import { RequestContext } from '../src/common/types/request-context';

/// Boots the real application against the test database, wired the same way
/// `main.ts` wires it — the validation pipe included, since half of what these
/// tests check is that bad input is refused.
export class AppFixture {
  app!: INestApplication;
  prisma!: PrismaClient;
  private jwt!: JwtService;
  private tables: string[] = [];

  async start(): Promise<void> {
    // Tickets go out with no pause in a real cafe. A suite that let them fire
    // on their own timer would race every test that looks at an order between
    // opening it and sending it, so here the pause is put back and `flush` is
    // the only thing that prints. The spec that covers printing straight away
    // sets this to zero for itself.
    process.env.KITCHEN_TICKET_QUIET_MS ??= '30000';

    // A box that has been provisioned keeps its branch in sync-config.json at
    // the working directory, and the app reads it ahead of the environment.
    // Run the suite on such a box and every test inherits that cafe's branch —
    // the public-endpoint specs fail on a machine that is simply in use. Point
    // the lookup at a path that does not exist so the tests get the empty box
    // they describe.
    process.env.SYNC_CONFIG_PATH ??= join(tmpdir(), 'sync-config.tests-have-no-branch.json');

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    this.app = moduleRef.createNestApplication();
    this.app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }),
    );
    await this.app.init();
    // Listen once, on a port the OS picks. Without this supertest opens and
    // closes the server around every single request, and the socket.io
    // gateway riding on the same HTTP server turns that churn into the
    // occasional "socket hang up" on whichever endpoint emits an event.
    await this.app.listen(0);

    this.jwt = this.app.get(JwtService);
    this.prisma = new PrismaClient();
    await this.prisma.$connect();
  }

  async stop(): Promise<void> {
    // The app first, the database second. Closing the app runs every service's
    // shutdown — the sync client stopping its loops, handlers finishing what
    // they were in the middle of — and all of that still needs the connection
    // it was using. Disconnecting first left those queries reaching for a
    // client that was already gone, and a rejection with nobody waiting for it
    // lands on whichever test happens to be running by then: a failure with no
    // message, in a suite unrelated to the cause, somewhere different each run.
    await this.app?.close();
    await this.prisma?.$disconnect();
  }

  /// One ingredient on the shelf, for the tech card every dish now needs.
  ///
  /// Since a dish may not be created without a card, and a card points at
  /// this branch's own products, every spec that makes a dish needs at least
  /// one product first. Put here rather than copied into each of them.
  async anIngredient(
    ctx: RequestContext,
    nameEn = `Ingredient ${Math.random().toString(36).slice(2, 8)}`,
  ): Promise<string> {
    const row = await this.prisma.stockProduct.create({
      data: {
        branchId: ctx.branchId,
        tenantId: ctx.tenantId,
        nameEn,
        baseUnit: 'G',
      },
      select: { id: true },
    });
    return row.id;
  }

  /// A bearer token for an arbitrary context. Beats logging in through the API
  /// in every test — the point here is what the endpoints do with a role, not
  /// how a PIN is checked.
  tokenFor(ctx: RequestContext): string {
    return this.jwt.sign(ctx);
  }

  /// Empties every table, leaving the schema alone. The list comes from the
  /// database rather than being written out here, so adding a model never
  /// leaves a test polluted by yesterday's rows.
  async reset(): Promise<void> {
    if (this.tables.length === 0) {
      const rows = await this.prisma.$queryRaw<{ tablename: string }[]>`
        SELECT tablename FROM pg_tables
         WHERE schemaname = 'public'
           AND tablename <> '_prisma_migrations'
      `;
      this.tables = rows.map((r) => `"${r.tablename}"`);
    }

    // Retried, because the app does not stop reading when a request returns.
    // Sync's applied-row handlers are deliberately fire-and-forget — they fan
    // out to websockets and read the order back — so a reset can land while
    // one of them still holds a share lock, and TRUNCATE's exclusive lock
    // deadlocks against it. Postgres picks a victim; waiting a moment and
    // asking again is the whole cure, and it is self-correcting rather than
    // a sleep tuned to one machine.
    for (let attempt = 1; ; attempt++) {
      try {
        await this.prisma.$executeRawUnsafe(
          `TRUNCATE TABLE ${this.tables.join(', ')} RESTART IDENTITY CASCADE`,
        );
        // Seeded by the migration that created the table, and nothing in the
        // app ever deletes it — only TRUNCATE does, which is this fixture's
        // own doing. Put it back, or sync reads a database no box ever has.
        await this.prisma.$executeRawUnsafe(
          `INSERT INTO sync_state (id) VALUES ('singleton') ON CONFLICT (id) DO NOTHING`,
        );
        return;
      } catch (err: any) {
        const deadlock = /40P01|deadlock/i.test(String(err?.message ?? err));
        // Twelve, not five: every dish now has a tech card, so a sale reads
        // and writes the ledger as well, and there is more in flight behind a
        // test than there used to be. Giving up here does not fail one test —
        // it leaves the next world to be built on yesterday's rows, and the
        // suite then fails somewhere that has nothing to do with the cause.
        if (!deadlock || attempt >= 12) throw err;
        await new Promise((r) => setTimeout(r, 50 * attempt));
      }
    }
  }
}

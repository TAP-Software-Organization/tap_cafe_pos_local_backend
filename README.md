# Cafe POS — Local Backend

Single-process NestJS + Prisma backend that runs on hardware physically inside a cafe
(a mini PC / NUC on the branch's LAN). The waiter app, tablet menu, and cashier app talk
to this directly — never to the internet — so ordering, kitchen tickets, and payments
keep working through a router reboot or an ISP outage.

> Status: early scaffold. No sync with a remote backend yet — see
> [`../tap_cafe_pos_backend/LOCAL-BACKEND-ARCHITECTURE.md`](../tap_cafe_pos_backend/LOCAL-BACKEND-ARCHITECTURE.md)
> for the full plan, including why this is a separate repo and how sync will eventually work.

Unlike the remote backend (14 Redis-connected microservices behind a gateway), this is
one plain NestJS application against a local Postgres — no Redis, no RPC, every module
talks to every other module through normal dependency injection.

## Prerequisites

- Node.js 22+
- Docker Desktop (for local Postgres)
- npm

## Setup

```bash
cp .env.example .env
npm install
npx prisma generate
docker compose up -d
npx prisma migrate dev
npm run seed     
npm run start:dev
```

`GET /health` — liveness check. `GET /docs` — Swagger UI.

## Database role: snapshot privilege

Binding a box to a branch (`POST /setup/provision`) loads the branch snapshot
inside a transaction that runs `SET session_replication_role = replica` so
foreign keys and the sync-capture trigger are off during the bulk load. That is
a superuser-level privilege. A dev box that connects as a superuser (e.g. your
local `postgres`/owner role) has it already; a hardened till that connects as a
least-privileged role (e.g. `pos_local`) does **not**, and provisioning refuses
up front with a clear message (nothing is wiped). Grant it once, as a superuser:

```sql
GRANT SET ON PARAMETER session_replication_role TO pos_local;  -- PostgreSQL 15+
```

On PostgreSQL < 15 the connecting role must be a superuser instead. The box also
logs this at boot if the privilege is missing, so it is visible before anyone
tries to (re)provision.

## Tests

```bash
npm run test       # unit tests — pure functions, no database
npm run test:e2e   # integration tests — boots the app against Postgres
npm run test:all
```

The integration tests run against a database of their own (`pos_local_test`),
created and migrated automatically on the first run; the dev database is never
touched. They boot the real `AppModule` with the same validation pipe as
`main.ts`, so what they exercise is what a client actually gets. Docker is not
required — any reachable Postgres will do.

Each test truncates every table and builds the small world it needs
(`test/seed-fixture.ts`) rather than reusing `prisma/seed.ts`: that file is a
growing demo fixture, and a test that breaks when someone adds a promotion to
it teaches nothing.

## Project layout

```
src/
  common/
    prisma/         PrismaModule / PrismaService
    guards/          AuthGuard, PermissionGuard (in-process — no RPC hop)
    decorators/      @CurrentContext(), @RequirePermission()
  modules/
    auth/            login, pin-login, refresh, me
    iam/             staff, roles, permissions, permission overrides
    menu/            categories, dishes, extras, combos, catalog
    tables/          halls, tables, waiter assignment, floor plan, table calls
    orders/          order lifecycle
    kitchen/         station routing, ticket status, ESC/POS printing
    payments/        capture, void, refund
    shifts/          open/close, cash reconciliation
prisma/
  schema.prisma      full RBAC + branch-scoped operational schema
```

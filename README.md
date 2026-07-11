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
    menu/            categories, dishes, extras, combos, stoplist, catalog
    tables/          halls, tables, waiter assignment, floor plan, table calls
    orders/          order lifecycle
    kitchen/         station routing, ticket status, ESC/POS printing
    payments/        capture, void, refund
    shifts/          open/close, cash reconciliation
prisma/
  schema.prisma      full RBAC + branch-scoped operational schema
```

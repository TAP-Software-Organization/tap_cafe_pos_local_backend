-- A warehouse: shelves with a door, and somebody who answers for it (card #138).
--
-- Until now a shelf hung straight off a cafe, so the only place stock could
-- live was a cafe. A network buying in bulk has nowhere to put it: the owner
-- wants a store with its own shelves that sells nothing and hands goods out
-- to the cafes.
--
-- Two shapes, one table:
--
--   a cafe's warehouse   — its stock is that cafe's, its till sells from it
--   an independent one   — the network's stock, no till, no guests, no menu
--
-- An independent warehouse is a branch that does not sell (`kind`). That is
-- not a trick to save a table: every stock row in both backends — products,
-- movements, counts, invoices, production — is keyed by branch_id, and sync
-- routes rows to boxes by it. A warehouse without a branch would mean making
-- that column optional everywhere and teaching sync what to do with a row
-- that belongs to no box. A branch that sells nothing costs one column.
--
-- What a non-selling branch is held out of — guests, menus, tables, orders,
-- QR, bookings, couriers — is enforced in code, not here; the column only
-- states which kind it is.
CREATE TYPE "BranchKind" AS ENUM ('CAFE', 'WAREHOUSE');

ALTER TABLE "branches" ADD COLUMN "kind" "BranchKind" NOT NULL DEFAULT 'CAFE';

CREATE TABLE "warehouses" (
  "id"         UUID NOT NULL DEFAULT gen_random_uuid(),
  "tenant_id"  UUID NOT NULL,
  -- Always set, for a cafe's warehouse and an independent one alike: the
  -- independent one's branch is the non-selling branch that is the warehouse.
  "branch_id"  UUID NOT NULL,
  "name_en"    VARCHAR(120) NOT NULL,
  "name_ru"    VARCHAR(120),
  "name_tm"    VARCHAR(120),
  "is_active"  BOOLEAN NOT NULL DEFAULT true,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "warehouses_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "warehouses_branch_idx" ON "warehouses" ("branch_id");
CREATE INDEX "warehouses_tenant_idx" ON "warehouses" ("tenant_id");

ALTER TABLE "warehouses" ADD CONSTRAINT "warehouses_branch_id_fkey"
  FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "warehouses" ADD CONSTRAINT "warehouses_tenant_id_fkey"
  FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Every shelf is in a warehouse. Nullable for the length of this migration,
-- so the shelves that already exist have somewhere to go first.
ALTER TABLE "storage_places" ADD COLUMN "warehouse_id" UUID;

-- One warehouse per cafe that keeps anything, named for what it is. The
-- cafe's shelves move into it: «Kitchen» and «Store room» stay exactly what
-- they were, they are simply inside a door now.
INSERT INTO "warehouses" ("id", "tenant_id", "branch_id", "name_en", "name_ru", "name_tm")
SELECT gen_random_uuid(), b."tenant_id", b."id", 'Warehouse', 'Склад', 'Ammar'
FROM "branches" b
WHERE EXISTS (SELECT 1 FROM "storage_places" p WHERE p."branch_id" = b."id");

UPDATE "storage_places" p
SET "warehouse_id" = w."id"
FROM "warehouses" w
WHERE w."branch_id" = p."branch_id" AND p."warehouse_id" IS NULL;

ALTER TABLE "storage_places" ALTER COLUMN "warehouse_id" SET NOT NULL;

ALTER TABLE "storage_places" ADD CONSTRAINT "storage_places_warehouse_id_fkey"
  FOREIGN KEY ("warehouse_id") REFERENCES "warehouses"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE INDEX "storage_places_warehouse_idx" ON "storage_places" ("warehouse_id");

-- Who may work a warehouse.
--
-- This replaces `storage_place_access` from card #135, which granted single
-- shelves. Two grants a level apart — this person may use that shelf, this
-- person runs that store — read as one rule until they disagree, and then
-- nobody can say which one is in force. A warehouse is the thing a person is
-- put in charge of, so the grant lives there.
--
-- The rule is the one #135 established, moved up a level, and it is the only
-- one both backends read:
--
--   no rows for the user  → every active warehouse of their branch
--   rows for the user     → exactly those warehouses
--
-- Empty means «everything», not «nothing»: every cafe already running has no
-- rows here, and an upgrade must not lock a kitchen out of its own store.
DROP TABLE IF EXISTS "storage_place_access";

CREATE TABLE "warehouse_access" (
  "id"           UUID NOT NULL DEFAULT gen_random_uuid(),
  "branch_id"    UUID NOT NULL,
  "warehouse_id" UUID NOT NULL,
  "user_id"      UUID NOT NULL,
  "created_at"   TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "warehouse_access_pkey" PRIMARY KEY ("id")
);

-- One row per pair: granting the same warehouse twice is the same grant.
CREATE UNIQUE INDEX "warehouse_access_warehouse_user_key"
  ON "warehouse_access" ("warehouse_id", "user_id");

-- Read by every stock query: «which warehouses may this person see».
CREATE INDEX "warehouse_access_user_idx" ON "warehouse_access" ("user_id", "branch_id");

ALTER TABLE "warehouse_access" ADD CONSTRAINT "warehouse_access_branch_id_fkey"
  FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "warehouse_access" ADD CONSTRAINT "warehouse_access_warehouse_id_fkey"
  FOREIGN KEY ("warehouse_id") REFERENCES "warehouses"("id") ON DELETE CASCADE ON UPDATE CASCADE;
-- A grant to a user who is gone is not a grant.
ALTER TABLE "warehouse_access" ADD CONSTRAINT "warehouse_access_user_id_fkey"
  FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

SELECT sync_attach('warehouses');
SELECT sync_attach('warehouse_access');
